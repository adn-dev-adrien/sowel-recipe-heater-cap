/**
 * Sowel Recipe: Heater Cap (plafond de chauffage)
 *
 * An electric heater behind a plain ON/OFF relay, a temperature sensor in the
 * room, and a guest who turns the radiator's own knob to the maximum. The
 * radiator regulates itself — this recipe never sets a setpoint, it only
 * decides when the relay is allowed to feed it.
 *
 * ── Three modes, one action pill ──────────────────────────────────────────
 *
 *  auto  (default) — the *veto* mode, the one that runs while guests are in.
 *        Two bounds own the relay (spec 003): at `maxTemp` and above it is
 *        open, at `maxTemp - hysteresis` and below it is closed. A hand on the
 *        relay at either bound gets `manualGrace`, then the bound wins again.
 *        Between the bounds the last action stands — the recipe's cut or a
 *        human's switch — until the room reaches the next bound. An open
 *        window opens the relay too.
 *
 *  frost — the *ownership* mode, for a place standing empty in winter. The
 *        relays stay open, and the recipe closes them only to hold the frost
 *        floor: heat below `frostTemp`, stop at `frostTemp + frostBand`.
 *        Switching back to `auto` hands the heaters back on, so the next guest
 *        finds a room that heats.
 *
 *  off   — recipe parked (summer). Anything it was holding open is handed back.
 *
 * ── Open windows ──────────────────────────────────────────────────────────
 *
 * Two detectors, in that order of trust:
 *
 *  1. Contacts. Either the ones listed in `windowSensors`, or — when that list
 *     is empty — whatever window contacts the zone already aggregates. An open
 *     contact must hold for a minute before it cuts (a window cracked open for
 *     twenty seconds is not worth an order), and closing restores immediately.
 *
 *  2. Temperature drop. No hardware needed: a fall of `dropDelta` inside
 *     `dropWindow` reads as an open window. It cuts, then hands the heat back
 *     when the room stops falling (the window was closed) or after
 *     `windowCutMax` at the latest — a heuristic must never be able to leave a
 *     room cold indefinitely.
 *
 *     A second, slower reading catches a tilted window that never drops fast:
 *     `slowDropDelta` lost within `slowDropWindow` (1 °C in 1 h) while the
 *     relays are on and the recipe wants heat. Same cut, same end rules.
 *
 * The heuristic is disabled as soon as `windowSensors` is filled in: contacts
 * say the truth, and running a guess alongside them only adds false positives.
 *
 * ── Heater with no effect ─────────────────────────────────────────────────
 *
 * Driven modes only, in `auto`. When the recipe has wanted heat with the relays
 * on for `faultAfter`, with no window cut and a live sensor, and the room is
 * still over 0.5 °C under target yet gained less than `faultRise`, the radiator
 * is doing nothing (off at its own switch, thermostat set too low, window left
 * open). The recipe raises an alarm and KEEPS heating. Only the recipe's own
 * wish counts: relays left on by a hand-back or by hand prove nothing. The
 * alarm resolves when the room comes within 0.3 °C of target while heating,
 * never on a mere rise (the sun lifts a room with a dead radiator) nor on the
 * heating stopping (it would flap every night). It is persisted, and stays
 * raised if the instance goes to frost/off meanwhile: only reaching the target
 * resolves it.
 *
 * ── Manual overrides ──────────────────────────────────────────────────────
 *
 * Somebody pressing the wall switch while the recipe holds the relay open gets
 * `manualGrace` (2 min by default) before the recipe puts it back. Long enough
 * for the gesture not to feel broken, short enough that the cap is still a cap.
 *
 * ── Degradations ──────────────────────────────────────────────────────────
 *
 * A mute sensor (no reading, or older than `tempMaxAge`) fails *open* in `auto`
 * — the cut is released and the guests keep their heating — and fails *closed*
 * in `frost`, where the relay is held on because a burst pipe costs more than
 * the kWh. Both are logged.
 */

import {
  DEFAULT_MODEL,
  HEAT_SETTLE_MS,
  MIN_STRETCH_MS,
  coastTo,
  learnFromCooling,
  learnFromHeating,
  readModel,
  timeToReach,
  type ThermalModel,
} from "./thermal.js";
import { buildOutside, localDate, parseHourly, type DaySnapshot, type Outside } from "./weather.js";
import {
  Occupancy,
  atMinute,
  hm,
  minuteOfDay,
  startOfDay,
  planAt,
  type Level,
  type OccupancyConfig,
  type Phase,
  type Source,
  type Stay,
  type Verdict,
  preheatSummary,
} from "./occupancy.js";

// ============================================================
// Types (mirrored from Sowel core — recipe packages don't import core)
// ============================================================

interface RecipeSlotDef {
  id: string;
  name: string;
  description: string;
  type:
    | "zone"
    | "equipment"
    | "number"
    | "duration"
    | "time"
    | "boolean"
    | "text"
    | "data-key"
    | "select";
  required: boolean;
  list?: boolean;
  defaultValue?: unknown;
  options?: { value: string; label: string }[];
  hiddenWhen?: { slot: string; equals: string | string[] };
  constraints?: {
    equipmentType?: string | string[];
    min?: number;
    max?: number;
    crossZone?: boolean;
    includeDescendants?: boolean;
  };
  group?: string;
}

interface RecipeSlotI18n {
  name: string;
  description: string;
  options?: Record<string, string>;
}

interface RecipeLangPack {
  name: string;
  description: string;
  slots?: Record<string, RecipeSlotI18n>;
  groups?: Record<string, string>;
}

interface RecipeActionDef {
  id: string;
  type: "cycle";
  stateKey: string;
  options: { value: string; label: string }[];
}

interface DataBindingLite {
  alias: string;
  value?: unknown;
  unit?: string;
  category?: string;
  enumValues?: string[];
  stale?: boolean;
  lastUpdated?: string | null;
}

interface OrderBindingLite {
  alias: string;
  type?: string;
  category?: string;
  enumValues?: string[];
}

interface EquipmentLite {
  id: string;
  name: string;
  type: string;
  status?: string;
  dataBindings: DataBindingLite[];
  orderBindings: OrderBindingLite[];
  computedData?: { alias: string; value: unknown }[];
}

interface ZoneAggregateLite {
  temperature?: number | null;
  openWindows?: number;
  openDoors?: number;
}

interface RecipeStateStore {
  get(key: string): unknown | null;
  set(key: string, value: unknown): void;
  delete(key: string): void;
  clear(): void;
}

interface RecipeContext {
  eventBus: {
    onType(type: string, handler: (event: Record<string, unknown>) => void): () => void;
    /** Absent on older cores: every call is guarded. */
    emit?(event: Record<string, unknown>): void;
  };
  equipmentManager: {
    getById(id: string): { id: string; name: string } | null;
    getByIdWithDetails(id: string): EquipmentLite | null;
  };
  zoneManager: { getById(id: string): { id: string; name: string } | null };
  zoneAggregator?: { getByZoneId(id: string): ZoneAggregateLite | null };
  logger: {
    info(obj: Record<string, unknown>, msg: string): void;
    warn(obj: Record<string, unknown>, msg: string): void;
    error(obj: Record<string, unknown>, msg: string): void;
    debug(obj: Record<string, unknown>, msg: string): void;
  };
  state: RecipeStateStore;
  log: (message: string, level?: "info" | "warn" | "error") => void;
  helpers: {
    parseDuration(value: unknown): number;
    formatDuration(ms: number): string;
  };
  dispatchOrder: (
    equipmentId: string,
    alias: string,
    value: unknown,
  ) => Promise<{ success: boolean; error?: string }>;
}

interface RecipeInstanceHandle {
  stop(): void;
  onAction?(action: string, payload?: Record<string, unknown>): void;
}

interface RecipeTileDef {
  icon?: string;
  summaryKey?: string;
  countdownKey?: string;
  actions?: string[];
}

interface RecipeDefinition {
  id: string;
  name: string;
  description: string;
  slots: RecipeSlotDef[];
  actions?: RecipeActionDef[];
  tile?: RecipeTileDef;
  i18n?: Record<string, RecipeLangPack>;
  validate(params: Record<string, unknown>, ctx: RecipeContext): void;
  createInstance(params: Record<string, unknown>, ctx: RecipeContext): RecipeInstanceHandle;
}

// ============================================================
// Tuning constants — deliberately not slots
// ============================================================

/** Re-evaluation cadence. Sensors report on their own schedule; this tick is
 *  what closes the loop on everything time-based (grace delays, cut ceilings). */
const TICK_MS = 30_000;

/** A relay state that disagrees with what we ordered is only read as a human
 *  action once our own order has had time to travel and be reported back. */
const ORDER_SETTLE_MS = 60_000;

/** With no readable relay state there is nothing to compare against, so the
 *  order is simply repeated at this interval instead of every tick. */
const BLIND_REPEAT_MS = 10 * 60_000;

/** How long a contact must read "open" before it cuts the heating. */
const WINDOW_CONFIRM_MS = 60_000;

/** Rise from the lowest point that reads as "the window was closed again". */
const DROP_RECOVERY_C = 0.3;

/** Quiet period after a heuristic cut ends, so a room that keeps cooling on its
 *  own does not trigger a second cut straight away. */
const DROP_REARM_MS = 15 * 60_000;

/** A drop is only believable with a few samples behind it. */
const DROP_MIN_SAMPLES = 3;

/** Where the heater-fault alarm clears: close enough to the target to say the
 *  radiator works, with the same 0.3 margin the heating itself uses. */
const FAULT_CLEAR_C = 0.3;

/** A room less than this under target is nearly there: no alarm worth raising. */
const FAULT_NEAR_C = 0.5;

/** Temperature history kept beyond `faultAfter`, so the sample "faultAfter ago"
 *  is always there to compare with. */
const FAULT_HISTORY_MARGIN_MS = 10 * 60_000;

/** One history point per this much time at most: sensors may report every few seconds. */
const FAULT_SAMPLE_GAP_MS = 15_000;

/** More than this between two rule-A ticks means some ticks skipped the watch. */
const FAULT_TICK_GAP_MS = 3 * TICK_MS;

/** Share of the slow window the samples must span before a slow drop is
 *  believed. Samples are cleared on every re-arm, and a count alone would let
 *  three fresh readings pass for an hour of history. */
const SLOW_DROP_COVER = 0.8;

const HEATER_TYPES = ["switch", "heater"];
const SENSOR_TYPES = ["sensor", "thermostat", "weather"];

const TEMP_ALIASES = ["temperature", "temp", "local_temperature", "current_temperature"];
const CONTACT_CATEGORIES = ["contact_window", "contact_door"];
const CONTACT_ALIASES = ["contact", "opening", "window", "door"];

type Mode = "auto" | "comfort" | "frost" | "off";
type SourceParam = "cap" | Source;
type Hold = "cap" | "window" | "low";

// ============================================================
// Pure helpers (exported for tests)
// ============================================================

export function toNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value.replace(",", "."));
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export function normalizeIds(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string" && !!v);
  if (typeof value === "string" && value.length > 0) return value.split(",").filter(Boolean);
  return [];
}

/** Relay state as reported by the device. */
export function isOnValue(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value > 0;
  if (typeof value === "string") {
    const v = value.trim().toLowerCase();
    return v === "on" || v === "true" || v === "1" || v === "open";
  }
  return false;
}

/**
 * Contact convention, same as core's zone aggregator: Zigbee reports
 * `contact: true` when the magnet is *in place*, so `false` is the open window.
 * Strings from other bridges are accepted on top of it.
 */
export function isContactOpen(value: unknown): boolean {
  if (value === false || value === 0) return true;
  if (value === true || value === 1) return false;
  if (typeof value === "string") {
    const v = value.trim().toLowerCase();
    if (v === "off" || v === "open" || v === "opened") return true;
    return false;
  }
  return false;
}

/** The on/off channel of a relay: `state` by convention, then the toggle
 *  category, then any ON/OFF enum (Tasmota-style `power1`), then a boolean. */
export function findOnOffOrderAlias(eq: EquipmentLite | null): string | null {
  const orders = eq?.orderBindings ?? [];
  const byName = orders.find((o) => o.alias === "state");
  if (byName) return byName.alias;
  const byCategory = orders.find(
    (o) => o.category === "light_toggle" || o.category === "toggle_power",
  );
  if (byCategory) return byCategory.alias;
  const byEnum = orders.find(
    (o) =>
      o.enumValues?.some((v) => v.toUpperCase() === "ON") &&
      o.enumValues?.some((v) => v.toUpperCase() === "OFF"),
  );
  if (byEnum) return byEnum.alias;
  return orders.find((o) => o.type === "boolean")?.alias ?? null;
}

/** The room temperature channel: the user's explicit pick, then the category,
 *  then the usual names. */
export function findTemperatureAlias(eq: EquipmentLite | null, preferred?: string): string | null {
  if (!eq) return null;
  if (preferred && eq.dataBindings.some((b) => b.alias === preferred)) return preferred;
  const byCategory = eq.dataBindings.find((b) => b.category === "temperature");
  if (byCategory) return byCategory.alias;
  for (const alias of TEMP_ALIASES) {
    if (eq.dataBindings.some((b) => b.alias === alias)) return alias;
  }
  return null;
}

export function findContactBinding(eq: EquipmentLite | null): DataBindingLite | null {
  if (!eq) return null;
  const byCategory = eq.dataBindings.find((b) => CONTACT_CATEGORIES.includes(b.category ?? ""));
  if (byCategory) return byCategory;
  return eq.dataBindings.find((b) => CONTACT_ALIASES.includes(b.alias)) ?? null;
}

function toBoolean(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const v = value.trim().toLowerCase();
    if (v === "true" || v === "1" || v === "yes") return true;
    if (v === "false" || v === "0" || v === "no") return false;
  }
  return fallback;
}

function readMode(value: unknown): Mode {
  return value === "frost" || value === "off" || value === "comfort" ? value : "auto";
}

export function readSource(value: unknown): SourceParam {
  return value === "schedule" || value === "stays" || value === "daynight" ? value : "cap";
}

/** `"HH:MM"` → minutes after midnight, or null. */
export function parseTime(value: unknown): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? "").trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  return h < 24 && min < 60 ? h * 60 + min : null;
}

export const WORKDAY_SETS: Record<string, number[]> = {
  "mon-fri": [1, 2, 3, 4, 5],
  "mon-sat": [1, 2, 3, 4, 5, 6],
  all: [0, 1, 2, 3, 4, 5, 6],
};

const MOTION_ALIASES = ["occupancy", "motion", "presence"];

/** A motion sensor's live verdict: `true` while it sees somebody. */
export function readMotion(eq: EquipmentLite | null): boolean | null {
  if (!eq) return null;
  const b =
    eq.dataBindings.find((x) => x.category === "motion") ??
    eq.dataBindings.find((x) => MOTION_ALIASES.includes(x.alias));
  if (!b || b.value === undefined || b.value === null) return null;
  return isOnValue(b.value);
}

/** A stay date as the stays equipment publishes it, in epoch ms, or null. */
export function parseStayDate(v: unknown): number | null {
  if (typeof v !== "string" || v.trim() === "") return null;
  // A bare date has no zone: Date.parse would read it as midnight UTC (01:00-02:00 here).
  const bare = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v.trim());
  const t = bare ? new Date(Number(bare[1]), Number(bare[2]) - 1, Number(bare[3])).getTime() : Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

/** The stays equipment published by the guestFlow plugin (or anything shaped like it). */
export function readStay(eq: EquipmentLite | null): Stay | null {
  if (!eq) return null;
  const value = (alias: string): unknown => eq.dataBindings.find((b) => b.alias === alias)?.value;
  const date = (alias: string): number | null => parseStayDate(value(alias));
  const occupied = value("occupied");
  // Nothing published yet (restart, plugin not connected): unknown, not "empty".
  if ([occupied, value("arrival"), value("departure")].every((x) => x === undefined || x === null)) return null;
  return {
    occupied: occupied === undefined || occupied === null ? false : isOnValue(occupied),
    arrival: date("arrival"),
    departure: date("departure"),
  };
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function round1(value: number): string {
  return (Math.round(value * 10) / 10).toFixed(1);
}

/** French decimal comma, for messages shown to people. */
function fr1(value: number): string {
  return round1(value).replace(".", ",");
}

/** A temperature as people say it: "21", "20,5". */
function fr(value: number): string {
  return String(Math.round(value * 10) / 10).replace(".", ",");
}

/** "2 h", "1 h 30", "45 min": the spans quoted in the alerts. */
function spanText(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m === 0 ? `${h} h` : `${h} h ${String(m).padStart(2, "0")}`;
}

// ============================================================
// Slots
// ============================================================

/**
 * `sensor` is deliberately the first single `equipment` slot: the recipe form
 * resolves a `data-key` slot's choices against that slot, so `tempKey` lists
 * the sensor's own aliases. Moving it would silently empty that dropdown.
 */
function buildSlots(): RecipeSlotDef[] {
  return [
    {
      id: "zone",
      name: "Zone",
      description: "Room the heater warms",
      type: "zone",
      required: true,
      group: "main",
    },
    {
      id: "heaters",
      name: "Heater relays",
      description: "On/off relays feeding the heaters",
      type: "equipment",
      required: true,
      list: true,
      constraints: { equipmentType: HEATER_TYPES, crossZone: true, includeDescendants: true },
      group: "main",
    },
    {
      id: "sensor",
      name: "Room sensor",
      description: "Temperature reading",
      type: "equipment",
      required: true,
      constraints: { equipmentType: SENSOR_TYPES, crossZone: true, includeDescendants: true },
      group: "main",
    },

    {
      id: "source",
      name: "Occupancy",
      description: "What decides when to heat",
      type: "select",
      required: false,
      defaultValue: "cap",
      options: [
        { value: "cap", label: "None — cap only" },
        { value: "schedule", label: "Work schedule" },
        { value: "stays", label: "Stays" },
        { value: "daynight", label: "Day / night" },
      ],
      group: "occupancy",
    },
    {
      id: "comfortTemp",
      name: "Day / comfort",
      description: "Target when occupied (°C)",
      type: "number",
      required: false,
      defaultValue: 20,
      constraints: { min: 10, max: 28 },
      hiddenWhen: { slot: "source", equals: "cap" },
      group: "occupancy",
    },
    {
      id: "nightTemp",
      name: "Night",
      description: "Target at night (°C)",
      type: "number",
      required: false,
      defaultValue: 17,
      constraints: { min: 5, max: 26 },
      hiddenWhen: { slot: "source", equals: ["cap", "schedule"] },
      group: "occupancy",
    },

    {
      id: "workdays",
      name: "Work days",
      description: "Days with work hours",
      type: "select",
      required: false,
      defaultValue: "mon-fri",
      options: [
        { value: "mon-fri", label: "Monday–Friday" },
        { value: "mon-sat", label: "Monday–Saturday" },
        { value: "all", label: "Every day" },
      ],
      hiddenWhen: { slot: "source", equals: ["cap", "stays", "daynight"] },
      group: "schedule",
    },
    {
      id: "workStart",
      name: "Work starts",
      description: "Comfort reached at",
      type: "time",
      required: false,
      defaultValue: "06:30",
      hiddenWhen: { slot: "source", equals: ["cap", "stays", "daynight"] },
      group: "schedule",
    },
    {
      id: "workEnd",
      name: "Work ends",
      description: "Planned end of the day",
      type: "time",
      required: false,
      defaultValue: "17:00",
      hiddenWhen: { slot: "source", equals: ["cap", "stays", "daynight"] },
      group: "schedule",
    },
    {
      id: "coastFrom",
      name: "Coast from",
      description: "Earliest early stop",
      type: "time",
      required: false,
      defaultValue: "15:00",
      hiddenWhen: { slot: "source", equals: ["cap", "stays", "daynight"] },
      group: "schedule",
    },

    {
      id: "stays",
      name: "Stays",
      description: "Equipment with occupied / arrival / departure",
      type: "equipment",
      required: false,
      constraints: { crossZone: true },
      hiddenWhen: { slot: "source", equals: ["cap", "schedule", "daynight"] },
      group: "stays",
    },
    {
      id: "guestThermostat",
      name: "Guest thermostat",
      description: "Lets the guest drive the room once a pre-heat had to heat (optional)",
      type: "equipment",
      required: false,
      constraints: { equipmentType: ["sensor"], crossZone: true },
      hiddenWhen: { slot: "source", equals: ["cap", "schedule", "daynight"] },
      group: "stays",
    },

    {
      id: "nightStart",
      name: "Night from",
      description: "Night temperature from",
      type: "time",
      required: false,
      defaultValue: "22:00",
      hiddenWhen: { slot: "source", equals: ["cap", "schedule"] },
      group: "night",
    },
    {
      id: "nightEnd",
      name: "Night until",
      description: "Day temperature reached at",
      type: "time",
      required: false,
      defaultValue: "07:00",
      hiddenWhen: { slot: "source", equals: ["cap", "schedule"] },
      group: "night",
    },
    {
      id: "coastMax",
      name: "Coast at most",
      description: "Before a lower target",
      type: "duration",
      required: false,
      defaultValue: "60m",
      hiddenWhen: { slot: "source", equals: ["cap", "schedule"] },
      group: "night",
    },

    {
      id: "motionSensors",
      name: "Motion sensors",
      description: "Empty = no presence detection",
      type: "equipment",
      required: false,
      list: true,
      constraints: { equipmentType: ["sensor"], crossZone: true, includeDescendants: true },
      hiddenWhen: { slot: "source", equals: "cap" },
      group: "presence",
    },
    {
      id: "confirmBy",
      name: "Day off if nobody by",
      description: "Nobody seen → day off",
      type: "time",
      required: false,
      defaultValue: "08:00",
      hiddenWhen: { slot: "source", equals: ["cap", "stays", "daynight"] },
      group: "presence",
    },
    {
      id: "slowInterval",
      name: "Check every",
      description: "Until the fast checks",
      type: "duration",
      required: false,
      defaultValue: "90m",
      hiddenWhen: { slot: "source", equals: ["cap", "stays", "daynight"] },
      group: "presence",
    },
    {
      id: "fastFrom",
      name: "Fast checks from",
      description: "Closer checks from",
      type: "time",
      required: false,
      defaultValue: "15:00",
      hiddenWhen: { slot: "source", equals: ["cap", "stays", "daynight"] },
      group: "presence",
    },
    {
      id: "fastInterval",
      name: "Then every",
      description: "Fast check interval",
      type: "duration",
      required: false,
      defaultValue: "30m",
      hiddenWhen: { slot: "source", equals: ["cap", "stays", "daynight"] },
      group: "presence",
    },
    {
      id: "sustainFor",
      name: "Out of hours, after",
      description: "Presence before heating",
      type: "duration",
      required: false,
      defaultValue: "15m",
      hiddenWhen: { slot: "source", equals: ["cap", "stays", "daynight"] },
      group: "presence",
    },
    {
      id: "absentAfter",
      name: "Stop after",
      description: "Without motion, out of hours",
      type: "duration",
      required: false,
      defaultValue: "30m",
      hiddenWhen: { slot: "source", equals: ["cap", "stays", "daynight"] },
      group: "presence",
    },
    {
      id: "idleAfter",
      name: "Room idle after",
      description: "Night temperature when unused",
      type: "duration",
      required: false,
      defaultValue: "2h",
      hiddenWhen: { slot: "source", equals: ["cap", "schedule"] },
      group: "presence",
    },

    {
      id: "outdoorSensor",
      name: "Outdoor sensor",
      description: "Live outdoor temperature",
      type: "equipment",
      required: false,
      constraints: { equipmentType: ["sensor", "weather"], crossZone: true },
      hiddenWhen: { slot: "source", equals: "cap" },
      group: "weather",
    },
    {
      id: "forecast",
      name: "Forecast",
      description: "Weather forecast equipment",
      type: "equipment",
      required: false,
      constraints: { equipmentType: ["weather_forecast"], crossZone: true },
      hiddenWhen: { slot: "source", equals: "cap" },
      group: "weather",
    },

    {
      id: "maxTemp",
      name: "Cap",
      description: "Cuts above (°C)",
      type: "number",
      required: true,
      defaultValue: 24,
      constraints: { min: 10, max: 30 },
      group: "cap",
    },
    {
      id: "hysteresis",
      name: "Restores at",
      description: "Cap minus (°C)",
      type: "number",
      required: false,
      defaultValue: 0.5,
      constraints: { min: 0.1, max: 3 },
      group: "cap",
    },
    {
      id: "manualGrace",
      name: "Manual tolerance",
      description: "Before capping again",
      type: "duration",
      required: false,
      defaultValue: "2m",
      group: "cap",
    },

    {
      id: "frostTemp",
      name: "Frost floor",
      description: "Heats below (°C)",
      type: "number",
      required: false,
      defaultValue: 12,
      constraints: { min: 2, max: 15 },
      group: "frost",
    },
    {
      id: "frostBand",
      name: "Frost band",
      description: "Stops floor + (°C)",
      type: "number",
      required: false,
      defaultValue: 2,
      constraints: { min: 0.5, max: 6 },
      group: "frost",
    },

    {
      id: "windowSensors",
      name: "Window contacts",
      description: "Empty = zone contacts",
      type: "equipment",
      required: false,
      list: true,
      constraints: { equipmentType: ["sensor"], crossZone: true, includeDescendants: true },
      group: "window",
    },
    {
      id: "windowCutMax",
      name: "Cut at most",
      description: "Then heats again",
      type: "duration",
      required: false,
      defaultValue: "45m",
      group: "window",
    },
    {
      id: "dropDetection",
      name: "Detect by drop",
      description: "Off when contacts are set",
      type: "boolean",
      required: false,
      defaultValue: true,
      group: "window",
    },
    {
      id: "dropDelta",
      name: "Drop of",
      description: "Reads as open (°C)",
      type: "number",
      required: false,
      defaultValue: 0.6,
      constraints: { min: 0.2, max: 3 },
      group: "window",
    },
    {
      id: "dropWindow",
      name: "Drop within",
      description: "Observation window",
      type: "duration",
      required: false,
      defaultValue: "10m",
      group: "window",
    },

    {
      id: "slowDropDelta",
      name: "Slow drop of",
      description: "Reads as ajar window (°C), 0 = off",
      type: "number",
      required: false,
      defaultValue: 1,
      constraints: { min: 0, max: 5 },
      group: "window",
    },
    {
      id: "slowDropWindow",
      name: "Slow drop within",
      description: "Observation window",
      type: "duration",
      required: false,
      defaultValue: "60m",
      group: "window",
    },

    {
      id: "faultAfter",
      name: "No effect after",
      description: "Alert if heating gets nowhere, 0 = off",
      type: "duration",
      required: false,
      defaultValue: "2h",
      group: "fault",
    },
    {
      id: "faultRise",
      name: "Minimum gain",
      description: "Over that time (°C)",
      type: "number",
      required: false,
      defaultValue: 0.3,
      constraints: { min: 0.1, max: 2 },
      group: "fault",
    },

    {
      id: "tempKey",
      name: "Temp. reading",
      description: "Empty = found alone",
      type: "data-key",
      required: false,
      group: "advanced",
    },
    {
      id: "tempMaxAge",
      name: "Reading valid for",
      description: "Older = mute sensor",
      type: "duration",
      required: false,
      defaultValue: "1h",
      group: "advanced",
    },
  ];
}

// ============================================================
// French pack — the instances run in FR
// ============================================================

const FR: RecipeLangPack = {
  name: "Chauffage intelligent",
  description:
    "Chauffe une pièce par des radiateurs sur relais marche/arrêt : horaires de travail, séjours ou jour/nuit, présence facultative, préchauffe apprise pour être à température à l'heure dite, météo, fenêtre ouverte et plafond. Sans source d'occupation, simple plafond de température.",
  groups: {
    main: "Équipements",
    occupancy: "Occupation",
    schedule: "Horaires",
    stays: "Séjours",
    night: "Nuit",
    presence: "Présence",
    weather: "Météo",
    cap: "Plafond",
    frost: "Absence / hors-gel",
    window: "Fenêtre ouverte",
    fault: "Radiateur sans effet",
    advanced: "Avancé",
  },
  slots: {
    zone: { name: "Zone", description: "Pièce chauffée" },
    heaters: { name: "Radiateurs", description: "Relais marche/arrêt, pilotés ensemble" },
    sensor: { name: "Sonde de la pièce", description: "Mesure de température" },
    source: {
      name: "Occupation",
      description: "Ce qui décide quand chauffer",
      options: {
        cap: "Aucune — plafond seul",
        schedule: "Horaires de travail",
        stays: "Séjours",
        daynight: "Jour / nuit",
      },
    },
    comfortTemp: { name: "Jour / confort", description: "Consigne quand c'est occupé (°C)" },
    nightTemp: { name: "Nuit", description: "Consigne la nuit (°C)" },
    workdays: {
      name: "Jours travaillés",
      description: "Jours avec horaires",
      options: { "mon-fri": "Lundi–vendredi", "mon-sat": "Lundi–samedi", all: "Tous les jours" },
    },
    workStart: { name: "Début du travail", description: "Confort atteint à" },
    workEnd: { name: "Fin du travail", description: "Fin prévue de la journée" },
    coastFrom: { name: "Roue libre dès", description: "Arrêt anticipé possible à partir de" },
    stays: { name: "Séjours", description: "Équipement occupé / arrivée / départ" },
    guestThermostat: {
      name: "Thermostat voyageur",
      description: "Laisse le voyageur piloter la pièce une fois qu'une préchauffe a dû chauffer (facultatif)",
    },
    nightStart: { name: "Nuit à partir de", description: "Consigne de nuit dès" },
    nightEnd: { name: "Nuit jusqu'à", description: "Consigne de jour atteinte à" },
    coastMax: { name: "Roue libre au plus", description: "Avant une consigne plus basse" },
    motionSensors: { name: "Détecteurs de présence", description: "Vide = pas de détection" },
    confirmBy: { name: "Congé si personne avant", description: "Personne vu → congé" },
    slowInterval: { name: "Vérifier toutes les", description: "Jusqu'aux vérifications rapprochées" },
    fastFrom: { name: "Vérif. rapprochées dès", description: "Heure de bascule" },
    fastInterval: { name: "Puis toutes les", description: "Vérifications rapprochées" },
    sustainFor: { name: "Hors horaires, après", description: "Présence avant de chauffer" },
    absentAfter: { name: "Arrêt après", description: "Sans mouvement, hors horaires" },
    idleAfter: { name: "Pièce vide après", description: "Consigne de nuit si inutilisée" },
    outdoorSensor: { name: "Sonde extérieure", description: "Température dehors en direct" },
    forecast: { name: "Prévisions", description: "Équipement de prévisions météo" },
    maxTemp: { name: "Plafond", description: "Coupe au-dessus (°C)" },
    hysteresis: { name: "Rétablit à", description: "Plafond moins (°C)" },
    manualGrace: { name: "Tolérance manuelle", description: "Avant de reprendre la main" },
    frostTemp: { name: "Absence / hors-gel", description: "Consigne quand c'est vide (°C)" },
    frostBand: { name: "Bande hors-gel", description: "Arrête à seuil + (°C)" },
    windowSensors: { name: "Contacts d'ouverture", description: "Vide = contacts de la zone" },
    windowCutMax: { name: "Coupure max", description: "Puis rend le chauffage" },
    dropDetection: { name: "Détection par chute", description: "Ignorée si contacts renseignés" },
    dropDelta: { name: "Chute de", description: "Vaut fenêtre ouverte (°C)" },
    dropWindow: { name: "Chute en", description: "Fenêtre d'observation" },
    slowDropDelta: { name: "Chute lente de", description: "Vaut fenêtre entrouverte (°C), 0 = off" },
    slowDropWindow: { name: "Chute lente en", description: "Fenêtre d'observation" },
    faultAfter: { name: "Sans effet après", description: "Alerte si le radiateur chauffe sans résultat, 0 = off" },
    faultRise: { name: "Gain minimum", description: "Sur cette durée (°C)" },
    tempKey: { name: "Donnée température", description: "Vide = trouvée seule" },
    tempMaxAge: { name: "Mesure valable", description: "Au-delà = sonde muette" },
  },
};

// ============================================================
// Recipe
// ============================================================

/** Gain (°C/h) assumed for a room that has never been heated under the recipe. */
const SEED_GAIN = 1;

export function createRecipe(): RecipeDefinition {
  return {
    id: "heater-cap",
    name: "Smart Heating",
    description:
      "Heats a room through on/off relays: work schedule, stays or day/night, optional presence, a learned pre-heat that reaches the target on time, weather, open-window cut-off and a ceiling. With no occupancy source, a plain temperature cap.",

    slots: buildSlots(),

    actions: [
      {
        id: "set_mode",
        type: "cycle",
        stateKey: "mode",
        options: [
          { value: "auto", label: "Auto" },
          { value: "comfort", label: "Confort" },
          { value: "frost", label: "Absent" },
          { value: "off", label: "Pause" },
        ],
      },
    ],

    tile: { icon: "Thermometer", actions: ["set_mode"] },

    i18n: { fr: FR },

    validate(params: Record<string, unknown>, ctx: RecipeContext): void {
      if (!params.zone) throw new Error("Zone is required");

      const heaterIds = normalizeIds(params.heaters);
      if (heaterIds.length === 0) throw new Error("At least one heater relay is required");
      for (const id of heaterIds) {
        const eq = ctx.equipmentManager.getByIdWithDetails(id);
        if (!eq) throw new Error("A selected heater relay no longer exists");
        if (!findOnOffOrderAlias(eq)) {
          throw new Error(`"${eq.name}" has no on/off order binding (expected alias "state")`);
        }
      }

      const sensorId = String(params.sensor ?? "");
      if (!sensorId) throw new Error("A room temperature sensor is required");
      const sensor = ctx.equipmentManager.getByIdWithDetails(sensorId);
      if (!sensor) throw new Error("The selected temperature sensor no longer exists");
      if (!findTemperatureAlias(sensor, String(params.tempKey ?? ""))) {
        throw new Error(
          `"${sensor.name}" exposes no temperature reading — pick the data key explicitly`,
        );
      }

      const maxTemp = toNumber(params.maxTemp) ?? 24;
      const hysteresis = toNumber(params.hysteresis) ?? 0.5;
      const frostTemp = toNumber(params.frostTemp) ?? 7;
      const frostBand = toNumber(params.frostBand) ?? 2;

      if (hysteresis <= 0) throw new Error("The restore margin must be greater than 0 °C");
      if (frostBand <= 0) throw new Error("The frost band must be greater than 0 °C");
      // Overlapping the two would let the frost floor fight the cap: one wants
      // the relay closed at the very temperature the other wants it open.
      if (frostTemp + frostBand >= maxTemp - hysteresis) {
        throw new Error(
          `The frost band (${frostTemp} + ${frostBand} °C) must stay below the cap (${maxTemp} - ${hysteresis} °C)`,
        );
      }

      // Duration slots: 0 switches the rule off, so it must not hit parseDuration's positivity.
      const spanOf = (value: unknown, fallback: string): number =>
        toNumber(value) === 0 ? 0 : ctx.helpers.parseDuration(value ?? fallback);

      const faultAfter = spanOf(params.faultAfter, "2h");
      if (faultAfter !== 0 && faultAfter < 30 * 60_000) {
        throw new Error("The no-effect delay must be at least 30 minutes (or 0 to switch the alert off)");
      }
      const faultRise = toNumber(params.faultRise) ?? 0.3;
      if (faultRise < 0.1 || faultRise > 2) throw new Error("The minimum gain must be between 0.1 and 2 °C");
      // The slow pair is only checked where the drop heuristic runs, and only
      // when the instance set it itself: an older instance with a wide
      // `dropDelta` or `dropWindow` must keep starting after the update — the
      // runtime simply leaves the slow detector off when the defaults clash.
      const isSet = (v: unknown): boolean => v !== undefined && v !== null && v !== "";
      const dropOn =
        toBoolean(params.dropDetection, true) &&
        normalizeIds(params.windowSensors).length === 0;
      const slowDelta = toNumber(params.slowDropDelta) ?? 1;
      if (dropOn && slowDelta !== 0 && (isSet(params.slowDropDelta) || isSet(params.slowDropWindow))) {
        const dropDeltaV = Math.max(0.2, toNumber(params.dropDelta) ?? 0.6);
        if (slowDelta < dropDeltaV) {
          throw new Error(`The slow drop (${slowDelta} °C) must not be under the fast one (${dropDeltaV} °C), or 0 to switch it off`);
        }
        const slowWindow = ctx.helpers.parseDuration(params.slowDropWindow ?? "60m");
        const fastWindow = ctx.helpers.parseDuration(params.dropWindow ?? "10m");
        if (slowWindow <= fastWindow) {
          throw new Error("The slow drop window must be longer than the fast one");
        }
      }

      const source = readSource(params.source);
      const guestParam = String(params.guestThermostat ?? "");
      if (guestParam) {
        if (source !== "stays") throw new Error("Thermostat voyageur : seulement avec la source Séjours");
        const guestEq = ctx.equipmentManager.getByIdWithDetails(guestParam);
        if (
          !guestEq ||
          !guestEq.dataBindings.some((b) => b.alias === "guestMode") ||
          !guestEq.orderBindings.some((b) => b.alias === "thermostat_status")
        ) {
          throw new Error("Pas un thermostat voyageur");
        }
      }
      if (source === "cap") return;

      const comfort = toNumber(params.comfortTemp) ?? 20;
      const night = toNumber(params.nightTemp) ?? 17;
      if (comfort > maxTemp - hysteresis) {
        throw new Error(`The comfort target (${comfort} °C) must stay under the cap minus its margin (${maxTemp - hysteresis} °C)`);
      }
      if (frostTemp + frostBand >= comfort) {
        throw new Error(`The away temperature (${frostTemp} + ${frostBand} °C) must stay below the comfort target (${comfort} °C)`);
      }
      if (source !== "schedule") {
        if (night > comfort) throw new Error(`The night target (${night} °C) cannot be above the day target (${comfort} °C)`);
        if (night <= frostTemp) throw new Error(`The night target (${night} °C) must be above the away temperature (${frostTemp} °C)`);
        const ns = parseTime(params.nightStart ?? "22:00");
        const ne = parseTime(params.nightEnd ?? "07:00");
        if (ns === null || ne === null) throw new Error("Night times must be HH:MM");
        if (ns === ne) throw new Error("The night cannot start and end at the same time");
      }

      if (source === "stays") {
        const staysId = String(params.stays ?? "");
        if (!staysId) {
          throw new Error(
            "Pick the stays equipment — without one, choose 'Day / night' and use the Absent / Auto pill",
          );
        }
        if (!ctx.equipmentManager.getByIdWithDetails(staysId)) {
          throw new Error("The selected stays equipment no longer exists");
        }
      }

      if (source === "schedule") {
        const t = (key: string, fallback: string): number => {
          const v = parseTime(params[key] ?? fallback);
          if (v === null) throw new Error(`${key} must be HH:MM`);
          return v;
        };
        const start = t("workStart", "06:30");
        const end = t("workEnd", "17:00");
        const coast = t("coastFrom", "15:00");
        if (start >= end) throw new Error("Work must end after it starts");
        if (coast <= start || coast > end) throw new Error("The coasting time must fall within work hours");
        if (normalizeIds(params.motionSensors).length > 0) {
          const confirm = t("confirmBy", "08:00");
          const fast = t("fastFrom", "15:00");
          if (!(start < confirm && confirm < end)) throw new Error("The day-off check must fall within work hours");
          if (!(confirm < fast && fast < end)) throw new Error("Fast checks must start between the day-off check and the end of work");
          const slow = ctx.helpers.parseDuration(params.slowInterval ?? "90m");
          const quick = ctx.helpers.parseDuration(params.fastInterval ?? "30m");
          if (quick > slow) throw new Error("Fast checks cannot be further apart than the slow ones");
          if (quick < 5 * 60_000) throw new Error("Checks closer than 5 minutes are not presence checks");
        }
      }
    },

    createInstance(params: Record<string, unknown>, ctx: RecipeContext): RecipeInstanceHandle {
      // ── Params ────────────────────────────────────────────

      const zoneId = String(params.zone ?? "");
      const heaterIds = normalizeIds(params.heaters);
      const sensorId = String(params.sensor ?? "");
      const windowIds = normalizeIds(params.windowSensors);

      const maxTemp = toNumber(params.maxTemp) ?? 24;
      const hysteresis = Math.max(0.1, toNumber(params.hysteresis) ?? 0.5);
      const frostTemp = toNumber(params.frostTemp) ?? 7;
      const frostBand = Math.max(0.5, toNumber(params.frostBand) ?? 2);
      const tempKeyParam = String(params.tempKey ?? "");

      const duration = (value: unknown, fallback: string): number => {
        try {
          const ms = ctx.helpers.parseDuration(value ?? fallback);
          return Number.isFinite(ms) && ms > 0 ? ms : ctx.helpers.parseDuration(fallback);
        } catch {
          return ctx.helpers.parseDuration(fallback);
        }
      };

      const graceMs = duration(params.manualGrace, "2m");
      const windowCutMaxMs = duration(params.windowCutMax, "45m");
      const dropWindowMs = duration(params.dropWindow, "10m");
      const tempMaxAgeMs = duration(params.tempMaxAge, "1h");
      const dropDelta = Math.max(0.2, toNumber(params.dropDelta) ?? 0.6);
      // Slow window (a tilted window): 0 switches it off. A window not longer
      // than the fast one would only repeat the fast detector.
      const slowDropDelta = Math.max(0, toNumber(params.slowDropDelta) ?? 1);
      const slowDropWindowMs = duration(params.slowDropWindow, "60m");
      // Defaults that clash with an older instance's wide fast settings switch
      // the slow detector off rather than refusing to start (see validate).
      const slowEnabled = slowDropDelta > 0 && slowDropDelta >= dropDelta && slowDropWindowMs > dropWindowMs;
      // Heater with no effect: 0 switches it off.
      const faultAfterMs = toNumber(params.faultAfter) === 0 ? 0 : duration(params.faultAfter, "2h");
      const faultRise = Math.max(0.1, toNumber(params.faultRise) ?? 0.3);
      // Contacts and a guess do not belong on the same window. Once contacts
      // are configured they are the only source, false positives included.
      const dropEnabled = toBoolean(params.dropDetection, true) && windowIds.length === 0;

      // ── Smart heating params (spec 002) ───────────────────

      const source = readSource(params.source);
      const driven = source !== "cap";
      const comfortTemp = toNumber(params.comfortTemp) ?? 20;
      const nightTemp = toNumber(params.nightTemp) ?? 17;
      const motionIds = normalizeIds(params.motionSensors);
      const staysId = String(params.stays ?? "");
      const guestId = source === "stays" ? String(params.guestThermostat ?? "") : "";
      const outdoorId = String(params.outdoorSensor ?? "");
      const forecastId = String(params.forecast ?? "");
      const time = (value: unknown, fallback: string): number => parseTime(value ?? fallback) ?? parseTime(fallback)!;
      const occCfg: OccupancyConfig = {
        source: source === "cap" ? "daynight" : source,
        hasMotion: motionIds.length > 0,
        workdays: WORKDAY_SETS[String(params.workdays ?? "mon-fri")] ?? WORKDAY_SETS["mon-fri"],
        workStart: time(params.workStart, "06:30"),
        workEnd: time(params.workEnd, "17:00"),
        confirmBy: time(params.confirmBy, "08:00"),
        fastFrom: time(params.fastFrom, "15:00"),
        nightStart: time(params.nightStart, "22:00"),
        nightEnd: time(params.nightEnd, "07:00"),
        slowIntervalMs: duration(params.slowInterval, "90m"),
        fastIntervalMs: duration(params.fastInterval, "30m"),
        sustainMs: duration(params.sustainFor, "15m"),
        absentAfterMs: duration(params.absentAfter, "30m"),
        idleAfterMs: duration(params.idleAfter, "2h"),
      };
      const coastFrom = time(params.coastFrom, "15:00");
      const coastMaxMs = duration(params.coastMax, "60m");

      // ── Persisted state ───────────────────────────────────

      let mode: Mode = readMode(ctx.state.get("mode"));
      /** What we last successfully *ordered*, per heater. A hand-back
       *  (`release`, `stop`) only switches on a relay found here as cut, never
       *  one the recipe did not cut itself. */
      const commanded = new Map<string, "on" | "off">();
      const storedCommands = ctx.state.get("commanded");
      if (storedCommands && typeof storedCommands === "object") {
        for (const [id, value] of Object.entries(storedCommands as Record<string, unknown>)) {
          if (value === "on" || value === "off") commanded.set(id, value);
        }
      }
      const storedHold = ctx.state.get("holding");
      let holding: Hold | null =
        storedHold === "cap" || storedHold === "window" || storedHold === "low" ? storedHold : null;
      let frostHeating = ctx.state.get("frostHeating") === true;

      // Sowel hot-reloads only this entry file on a package update: `./thermal.js`
      // stays the version loaded at boot until Sowel restarts. A gain that was
      // never learned is therefore re-seeded here as well, so a new seed takes
      // effect on update. Keep SEED_GAIN equal to DEFAULT_MODEL.gain.
      const stored = readModel(ctx.state.get("model"));
      let model: ThermalModel = {
        ...stored,
        gain: stored.gainSamples === 0 ? SEED_GAIN : stored.gain,
        // A stale thermal.js (see above) knows nothing of the sun term.
        solar: Number.isFinite(stored.solar) ? stored.solar : 0,
        solarSamples: Number.isFinite(stored.solarSamples) ? stored.solarSamples : 0,
      };
      const occupancy = new Occupancy(occCfg, ctx.state.get("occupancy"));
      let comfortUntil = typeof ctx.state.get("comfortUntil") === "number" ? (ctx.state.get("comfortUntil") as number) : null;
      let preheat: { until: number; target: number; startedAt: number } | null = null;
      {
        const p = ctx.state.get("preheat") as { until?: unknown; target?: unknown; startedAt?: unknown } | null;
        if (p && typeof p.until === "number" && typeof p.target === "number" && typeof p.startedAt === "number") {
          preheat = { until: p.until, target: p.target, startedAt: p.startedAt };
        }
      }
      /** Spec 005: the stay a pre-heat had to heat for — the guest may drive the room until it ends. */
      let guestOpen: { arrival: number; departure: number } | null = null;
      {
        const g = ctx.state.get("guestOpen") as { arrival?: unknown; departure?: unknown } | null;
        if (g && typeof g.arrival === "number" && typeof g.departure === "number") {
          guestOpen = { arrival: g.arrival, departure: g.departure };
        }
      }
      let lastHeatedAt: number | null =
        typeof ctx.state.get("lastHeatedAt") === "number" ? (ctx.state.get("lastHeatedAt") as number) : null;
      let onOrders = 0;
      let guestStatusJson = "";
      let guestStatusAt = 0;
      let guestWishLogged = "";
      let guestIgnoredLogged = false;
      let guestNow: { target: number; text: string } | null = null;
      let lastPreheatStart = typeof ctx.state.get("lastPreheatStart") === "number" ? (ctx.state.get("lastPreheatStart") as number) : null;
      let snapshots: DaySnapshot[] = Array.isArray(ctx.state.get("forecastSnapshots"))
        ? (ctx.state.get("forecastSnapshots") as DaySnapshot[])
        : [];
      let heating = ctx.state.get("heating") === true;
      let coasting = false;
      /** The raised "heater with no effect" alarm; persisted so a restart neither
       *  forgets it nor raises it twice. `min` is the lowest room reading since. */
      let fault: { raisedAt: number; min: number } | null = null;
      {
        const f = ctx.state.get("fault") as { raisedAt?: unknown; min?: unknown } | null;
        if (f && typeof f.raisedAt === "number") {
          fault = { raisedAt: f.raisedAt, min: typeof f.min === "number" ? f.min : 0 };
        }
      }

      // ── Volatile state ────────────────────────────────────

      const graceUntil = new Map<string, number>();
      /** Per-heater view of the order in flight: what we want, whether the
       *  relay has actually sat there during this hold, and when we last said
       *  so. Reset whenever the intent changes, so a fresh cut never inherits
       *  the previous target's grace. */
      const drive = new Map<string, { target: "on" | "off"; reached: boolean; lastSentAt: number }>();
      const samples: Array<{ t: number; v: number }> = [];
      /** Room readings for the no-effect watch, separate from `samples` which
       *  the window heuristic clears at will. */
      const faultHistory: Array<{ t: number; v: number }> = [];
      /** Start of the current run of "recipe wants heat, relays on, nothing in
       *  the way"; null as soon as any of those fails. */
      let faultSince: number | null = null;
      let faultTickAt: number | null = null;
      const warned = new Set<string>();
      const published = new Map<string, unknown>();
      let contactOpenSince: number | null = null;
      let dropCutAt: number | null = null;
      let dropMin: number | null = null;
      let dropRearmAt = 0;
      let stopped = false;
      let running = false;
      const unsubs: Array<() => void> = [];

      // ── Small utilities ───────────────────────────────────

      function nameOf(id: string): string {
        return ctx.equipmentManager.getById(id)?.name ?? id.slice(0, 8);
      }

      function eqOf(id: string): EquipmentLite | null {
        try {
          return ctx.equipmentManager.getByIdWithDetails(id);
        } catch {
          return null;
        }
      }

      function warnOnce(key: string, message: string): void {
        if (warned.has(key)) return;
        warned.add(key);
        ctx.log(message, "warn");
      }

      function publish(key: string, value: unknown): void {
        if (published.get(key) === value) return;
        published.set(key, value);
        ctx.state.set(key, value);
      }

      /** State writes reach the UI over the wire: only write what changed. */
      const saved = new Map<string, string>();
      function save(key: string, value: unknown): void {
        const json = JSON.stringify(value ?? null);
        if (saved.get(key) === json) return;
        saved.set(key, json);
        ctx.state.set(key, value);
      }

      function persist(): void {
        save("mode", mode);
        save("commanded", Object.fromEntries(commanded));
        save("holding", holding);
        save("frostHeating", frostHeating);
      }

      // ── Reads ─────────────────────────────────────────────

      function tempAlias(): string | null {
        return findTemperatureAlias(eqOf(sensorId), tempKeyParam);
      }

      /** `null` means unusable: missing, non-numeric, or older than `tempMaxAge`. */
      function readTemp(now: number): number | null {
        const eq = eqOf(sensorId);
        const alias = findTemperatureAlias(eq, tempKeyParam);
        if (!eq || !alias) return null;
        const binding = eq.dataBindings.find((b) => b.alias === alias);
        if (!binding) return null;
        if (binding.lastUpdated) {
          const at = Date.parse(String(binding.lastUpdated).replace(" ", "T"));
          if (Number.isFinite(at) && now - at > tempMaxAgeMs) return null;
        } else if (binding.stale === true) {
          return null;
        }
        return toNumber(binding.value);
      }

      function readRelayState(eq: EquipmentLite | null): boolean | null {
        if (!eq) return null;
        const alias = findOnOffOrderAlias(eq);
        const binding =
          (alias ? eq.dataBindings.find((b) => b.alias === alias) : undefined) ??
          eq.dataBindings.find((b) => b.category === "light_state") ??
          eq.dataBindings.find((b) => b.alias === "state");
        if (!binding || binding.value === undefined || binding.value === null) return null;
        return isOnValue(binding.value);
      }

      /**
       * `null` when the home has nothing to say about windows — that is what
       * lets the drop heuristic be the only detector without pretending the
       * windows are all closed.
       */
      function readContacts(now: number): boolean | null {
        let sawSource = false;
        let open = false;

        for (const id of windowIds) {
          const binding = findContactBinding(eqOf(id));
          if (!binding) continue;
          sawSource = true;
          if (isContactOpen(binding.value)) open = true;
        }

        if (!sawSource && zoneId && ctx.zoneAggregator) {
          const agg = ctx.zoneAggregator.getByZoneId(zoneId);
          if (agg && typeof agg.openWindows === "number") {
            sawSource = true;
            open = agg.openWindows > 0;
          }
        }

        if (!sawSource) return null;
        if (!open) {
          contactOpenSince = null;
          return false;
        }
        if (contactOpenSince === null) {
          contactOpenSince = now;
          return false;
        }
        return now - contactOpenSince >= WINDOW_CONFIRM_MS;
      }

      // ── Open-window heuristic ─────────────────────────────

      function recordSample(now: number, temp: number | null): void {
        if (temp === null) return;
        samples.push({ t: now, v: temp });
        const keepFrom = now - Math.max(dropWindowMs, slowEnabled ? slowDropWindowMs : 0) * 2;
        while (samples.length > 0 && samples[0].t < keepFrom) samples.shift();
      }

      function endDrop(now: number): void {
        dropCutAt = null;
        dropMin = null;
        dropRearmAt = now + DROP_REARM_MS;
        samples.length = 0;
      }

      /**
       * `suspended` is what keeps the heuristic honest. The recipe's own cuts
       * cool the room, and a frost-mode house cools all winter: sampling
       * through either would have every cap cut re-read as an open window and
       * hold the heating off for `windowCutMax`. The detector only runs while
       * the heating is actually free to work, and rearms afterwards.
       */
      function evaluateDrop(now: number, temp: number | null, suspended: boolean): boolean {
        if (!dropEnabled) return false;
        if (suspended) {
          if (dropCutAt !== null) endDrop(now);
          else {
            samples.length = 0;
            dropRearmAt = Math.max(dropRearmAt, now + DROP_REARM_MS);
          }
          return false;
        }
        if (temp === null) {
          // Cutting on a guess needs a live reading to end the cut; without one
          // the safe move is to stop guessing.
          if (dropCutAt !== null) endDrop(now);
          return false;
        }

        if (dropCutAt !== null) {
          dropMin = dropMin === null ? temp : Math.min(dropMin, temp);
          if (now - dropCutAt >= windowCutMaxMs) {
            ctx.log(
              `Fenêtre : ${ctx.helpers.formatDuration(windowCutMaxMs)} de coupure atteints, chauffage rendu`,
            );
            endDrop(now);
            return false;
          }
          if (temp >= dropMin + DROP_RECOVERY_C) {
            ctx.log(`Fenêtre : la température repart (${round1(temp)} °C), chauffage rendu`);
            endDrop(now);
            return false;
          }
          return true;
        }

        if (now < dropRearmAt) return false;
        const inWindow = samples.filter((s) => s.t >= now - dropWindowMs);
        if (inWindow.length >= DROP_MIN_SAMPLES) {
          const peak = Math.max(...inWindow.map((s) => s.v));
          if (peak - temp >= dropDelta) {
            dropCutAt = now;
            dropMin = temp;
            ctx.log(
              `Chute de ${round1(peak - temp)} °C en moins de ${ctx.helpers.formatDuration(dropWindowMs)} — fenêtre probablement ouverte, chauffage coupé`,
            );
            return true;
          }
        }

        // Slow drop: a tilted window cools a room by an hour's worth, never in
        // ten minutes. Only while the relays are on and heat is wanted — the
        // caller's `suspended` covers the recipe's own cuts, this adds the
        // relays — or the room is cooling for reasons that are not a window.
        if (slowEnabled && driven && relaysOn()) {
          const slow = samples.filter((s) => s.t >= now - slowDropWindowMs);
          // The samples must really span the window, not merely number three.
          if (
            slow.length >= DROP_MIN_SAMPLES &&
            now - slow[0].t >= slowDropWindowMs * SLOW_DROP_COVER
          ) {
            const peak = Math.max(...slow.map((s) => s.v));
            if (peak - temp >= slowDropDelta) {
              dropCutAt = now;
              dropMin = temp;
              ctx.log(
                `Chute lente de ${fr1(peak - temp)} °C en ${spanText(slowDropWindowMs)} — fenêtre probablement entrouverte, chauffage coupé`,
              );
              return true;
            }
          }
        }
        return false;
      }

      /** No heater reported off. A relay that reports nothing counts as on:
       *  the recipe cannot tell, and was ordering it on anyway. */
      function relaysOn(): boolean {
        return heaterIds.every((id) => readRelayState(eqOf(id)) !== false);
      }

      // ── Heater with no effect ─────────────────────────────

      const alarmId = `heater-cap:fault:${zoneId}:${sensorId}`;
      function alarmSource(): string {
        return (zoneId && ctx.zoneManager.getById(zoneId)?.name) || "Chauffage intelligent";
      }
      function emitAlarm(event: Record<string, unknown>): void {
        try {
          ctx.eventBus.emit?.({ ...event, alarmId, source: alarmSource(), zoneId: zoneId || null });
        } catch {
          /* an alarm must never break the regulation */
        }
      }

      /**
       * `wanted` is the recipe's own wish to heat this tick (after window,
       * coast, sun and mute), never a relay merely seen on: relays left on by a
       * hand-back, by hand or by the mute-sensor fail-open prove nothing about
       * the radiator.
       */
      /** Forget the current run and its readings: what follows a gap is a new run. */
      function breakFaultRun(): void {
        faultSince = null;
        faultHistory.length = 0;
      }

      function watchFault(now: number, temp: number | null, target: number, wanted: boolean, prevHeating: boolean, windowOpen: boolean): void {
        // Ticks that never reached here (pause, frost, unreadable stays) are a
        // gap: heating on both sides of it is not one unbroken run.
        const gap = faultTickAt !== null && now - faultTickAt > FAULT_TICK_GAP_MS;
        faultTickAt = now;
        if (gap) breakFaultRun();
        if (temp === null) {
          faultSince = null;
          return;
        }

        if (fault !== null) {
          fault.min = Math.min(fault.min, temp);
          save("fault", fault);
          if ((wanted || prevHeating) && temp >= target - FAULT_CLEAR_C) {
            ctx.log(`Radiateur de nouveau efficace : ${fr1(temp)} °C atteints`);
            emitAlarm({ type: "system.alarm.resolved", message: `Consigne atteinte (${fr1(temp)} °C)` });
            fault = null;
            save("fault", null);
          }
          return;
        }

        // `auto` only: forced comfort suspends the window heuristic, so a
        // window left open there would read as a dead radiator.
        if (faultAfterMs <= 0 || !driven || mode !== "auto") {
          breakFaultRun();
          return;
        }

        const last = faultHistory[faultHistory.length - 1];
        if (!last || now - last.t >= FAULT_SAMPLE_GAP_MS) faultHistory.push({ t: now, v: temp });
        const keepFrom = now - faultAfterMs - FAULT_HISTORY_MARGIN_MS;
        while (faultHistory.length > 0 && faultHistory[0].t < keepFrom) faultHistory.shift();

        // Any interruption restarts the window: it must be one unbroken run.
        if (!wanted || windowOpen || !relaysOn()) {
          faultSince = null;
          return;
        }
        if (faultSince === null) {
          faultSince = now;
          // The run's first reading is what a later `faultAfter` is measured against.
          if (faultHistory[faultHistory.length - 1]?.t !== now) faultHistory.push({ t: now, v: temp });
          return;
        }
        if (now - faultSince < faultAfterMs) return;
        if (temp >= target - FAULT_NEAR_C) return;

        // Compare with the reading from `faultAfter` ago, within this run.
        let past: { t: number; v: number } | null = null;
        for (const p of faultHistory) {
          if (p.t < faultSince) continue;
          if (p.t > now - faultAfterMs) break;
          past = p;
        }
        if (!past || temp - past.v >= faultRise) return;

        fault = { raisedAt: now, min: temp };
        save("fault", fault);
        const message = `Radiateur sans effet : chauffe depuis ${spanText(faultAfterMs)}, ${fr1(past.v)} → ${fr1(temp)} °C — radiateur arrêté, thermostat trop bas ou fenêtre ouverte ?`;
        ctx.log(message, "warn");
        emitAlarm({ type: "system.alarm.raised", level: "warning", message });
      }

      // ── Orders ────────────────────────────────────────────

      function resolveOnOffValue(eq: EquipmentLite, target: "on" | "off"): unknown {
        const alias = findOnOffOrderAlias(eq);
        const order = alias ? eq.orderBindings.find((o) => o.alias === alias) : undefined;
        if (order?.enumValues?.length) {
          return order.enumValues.find((v) => v.toLowerCase() === target) ?? target.toUpperCase();
        }
        if (order?.type === "boolean") return target === "on";
        return target.toUpperCase();
      }

      async function send(id: string, target: "on" | "off", force = false): Promise<boolean> {
        if (stopped && !force) return false;
        const eq = eqOf(id);
        const alias = eq ? findOnOffOrderAlias(eq) : null;
        if (!eq || !alias) {
          warnOnce(`no-order:${id}`, `${nameOf(id)} : aucun ordre marche/arrêt disponible`);
          return false;
        }
        try {
          const res = await ctx.dispatchOrder(id, alias, resolveOnOffValue(eq, target));
          if (res && typeof res === "object" && res.success === false) {
            ctx.log(
              `${nameOf(id)} : échec de l'ordre ${target.toUpperCase()} — ${res.error ?? "erreur inconnue"}`,
              "error",
            );
            return false;
          }
          if (stopped && !force && target === "off") {
            // The instance was stopped while this cut was in flight: nobody owns it any more.
            void send(id, "on", true).catch(() => undefined);
            return false;
          }
          const at = Date.now();
          const d = drive.get(id);
          if (d && d.target === target) d.lastSentAt = at;
          else drive.set(id, { target, reached: false, lastSentAt: at });
          commanded.set(id, target);
          if (target === "on") onOrders++;
          return true;
        } catch (err: unknown) {
          ctx.log(
            `${nameOf(id)} : échec de l'ordre ${target.toUpperCase()} — ${messageOf(err)}`,
            "error",
          );
          return false;
        }
      }

      /**
       * Drive one relay towards `target`, honouring the manual-override grace.
       *
       * The grace hinges on `reached`, not on who sent the last order: a relay
       * that has *sat* at the target during this hold and then leaves it was
       * moved by a human, whether the recipe opened it or found it open. That
       * distinction is the whole point — the guest who presses the wall switch
       * in an already-capped room gets the same two minutes as the one who
       * presses it after the recipe cut.
       *
       * Ownership (`commanded`) is a separate book, written only when the
       * recipe itself sends the order, so `release()` can never switch on a
       * heater the guest had switched off.
       */
      async function applyTarget(id: string, target: "on" | "off", now: number): Promise<void> {
        const eq = eqOf(id);
        if (!eq) return;
        const state = readRelayState(eq);
        const want = target === "on";

        let d = drive.get(id);
        if (!d || d.target !== target) {
          // New intent: act on it without waiting, and forget any grace that
          // belonged to the previous target.
          d = { target, reached: false, lastSentAt: 0 };
          drive.set(id, d);
          graceUntil.delete(id);
        }

        if (state === want) {
          d.reached = true;
          graceUntil.delete(id);
          return;
        }

        // Our own order may simply not have been reported back yet.
        if (d.lastSentAt > 0 && now - d.lastSentAt < ORDER_SETTLE_MS) return;

        if (state === null) {
          // Blind: nothing to compare against, so send once then refresh rarely.
          if (d.lastSentAt === 0 || now - d.lastSentAt >= BLIND_REPEAT_MS) await send(id, target);
          return;
        }

        // Neither ordered by us nor ever settled there during this hold: the
        // relay has simply never been where we want it, so this is the recipe
        // doing its job rather than a human undoing it. No grace.
        //
        // `lastSentAt` counts as well as `reached`, or a guest flipping the
        // switch back within the same tick as our cut would be re-cut on the
        // spot — the very move the tolerance exists to soften.
        if (!d.reached && d.lastSentAt === 0) {
          await send(id, target);
          return;
        }

        // It had settled at the target and left it: somebody moved it by hand.
        const until = graceUntil.get(id);
        if (until === undefined) {
          graceUntil.set(id, now + graceMs);
          ctx.log(
            `${nameOf(id)} : commande manuelle, tolérée ${ctx.helpers.formatDuration(graceMs)}`,
          );
          return;
        }
        if (now < until) return;
        graceUntil.delete(id);
        ctx.log(
          `${nameOf(id)} : fin de la tolérance, ${target === "off" ? "coupure rétablie" : "chauffage rétabli"}`,
        );
        await send(id, target);
      }

      /** Hand back every relay the recipe is holding open, and forget them. */
      async function release(reason: string): Promise<void> {
        const ids = heaterIds.filter((id) => commanded.get(id) === "off");
        holding = null;
        contactOpenSince = null;
        graceUntil.clear();
        drive.clear();
        if (ids.length === 0) {
          persist();
          return;
        }
        for (const id of ids) {
          // Already back on (by hand): nothing to order, just forget the cut.
          if (readRelayState(eqOf(id)) === true || (await send(id, "on"))) commanded.delete(id);
        }
        ctx.log(`Chauffage rendu — ${reason}`);
        persist();
      }

      // ── Modes ─────────────────────────────────────────────

      async function autoTick(now: number, temp: number | null, windowOpen: boolean): Promise<void> {
        const restoreAt = maxTemp - hysteresis;
        // A room at the frost floor is a building problem, not a comfort one:
        // nothing the recipe does may keep the heating off down there.
        const frostFloor = temp !== null && temp <= frostTemp;

        let want: Hold | null = null;
        let accepted = false;
        if (!frostFloor) {
          if (windowOpen) want = "window";
          else if (temp !== null) {
            if (temp >= maxTemp) want = "cap";
            // Hysteresis: once cutting, keep cutting until the room has really
            // come back down, or the relay would chatter around the cap —
            // unless somebody switched it back on by hand: between the bounds
            // the last action stands.
            else if (holding === "cap" && temp > restoreAt) {
              accepted = switchedOnByHand();
              if (!accepted) want = "cap";
            }
          }
        }
        // The low bound: the room is cold enough that the heating must be
        // possible, whoever switched the relay off.
        if (want === null && temp !== null && temp <= restoreAt) want = "low";

        if (want === null) {
          if (holding !== null) {
            const reason = accepted
              ? `allumé à la main, gardé jusqu'à ${maxTemp} °C`
              : temp === null
                ? "sonde muette"
                : holding === "window"
                  ? "fenêtre refermée"
                  : null;
            if (reason === null) {
              holding = null;
              persist();
            } else await release(reason);
          }
          publish("status", temp === null ? "sensor-mute" : "normal");
          return;
        }

        if (holding !== want) {
          const previous = holding;
          holding = want;
          // A new hold starts a new story per heater: whatever the relays did
          // under the previous one must not buy anyone a grace delay now.
          drive.clear();
          graceUntil.clear();
          if (want === "low") {
            const off = heaterIds.some((id) => readRelayState(eqOf(id)) === false);
            if (previous === "cap" || previous === "window") {
              ctx.log(`Chauffage rendu — ${round1(temp!)} °C, sous ${round1(restoreAt)} °C`);
            } else if (off) {
              ctx.log(`${round1(temp!)} °C ≤ ${round1(restoreAt)} °C — relais remis sous tension`);
            }
          } else {
            ctx.log(
              want === "cap"
                ? `Plafond atteint (${temp === null ? "?" : round1(temp)} °C ≥ ${maxTemp} °C) — chauffage coupé`
                : "Fenêtre ouverte — chauffage coupé",
            );
          }
          persist();
        }

        const target = want === "low" ? "on" : "off";
        for (const id of heaterIds) await applyTarget(id, target, now);
        publish("status", want === "low" ? "normal" : want === "cap" ? "capped" : "window");
      }

      /** Between the bounds, after a cut: has a human put a relay back on?
       *  Only a relay seen off since the cut counts, so our own order that has
       *  not been reported yet never reads as a hand on the switch. */
      function switchedOnByHand(): boolean {
        return heaterIds.some((id) => {
          const d = drive.get(id);
          return d?.target === "off" && d.reached && readRelayState(eqOf(id)) === true;
        });
      }

      async function frostTick(now: number, temp: number | null, windowOpen: boolean): Promise<void> {
        if (temp === null) {
          // Blind frost guard. Heating an empty house needlessly costs money;
          // letting the pipes freeze costs a plumber and a ruined season.
          warnOnce(
            "frost-blind",
            `Sonde « ${nameOf(sensorId)} » muette — hors-gel à l'aveugle, chauffage maintenu`,
          );
          frostHeating = true;
          for (const id of heaterIds) await applyTarget(id, "on", now);
          publish("status", "frost-blind");
          persist();
          return;
        }
        warned.delete("frost-blind");

        if (temp <= frostTemp) {
          if (!frostHeating) {
            frostHeating = true;
            ctx.log(`Hors-gel : ${round1(temp)} °C ≤ ${frostTemp} °C — chauffage relancé`);
            persist();
          }
          if (windowOpen) {
            warnOnce(
              "frost-window",
              "Fenêtre ouverte pendant le hors-gel — le chauffage est maintenu quand même",
            );
          }
        } else if (temp >= frostTemp + frostBand) {
          if (frostHeating) {
            frostHeating = false;
            ctx.log(`Hors-gel : ${round1(temp)} °C atteints — chauffage coupé`);
            persist();
          }
          warned.delete("frost-window");
        }

        const target = frostHeating ? "on" : "off";
        for (const id of heaterIds) await applyTarget(id, target, now);
        publish("status", frostHeating ? "frost-heating" : "frost-idle");
      }

      // ── Smart heating (spec 002) ──────────────────────────

      function readOutdoor(): number | null {
        if (!outdoorId) return null;
        const eq = eqOf(outdoorId);
        const alias = findTemperatureAlias(eq);
        const b = alias ? eq?.dataBindings.find((x) => x.alias === alias) : undefined;
        return b ? toNumber(b.value) : null;
      }

      function forecastValue(alias: string): unknown {
        if (!forecastId) return undefined;
        return eqOf(forecastId)?.dataBindings.find((b) => b.alias === alias)?.value;
      }

      /** Decision D: the plugin publishes tomorrow onwards only, so every evening
       *  the recipe keeps tomorrow's min/max — it will be "today" after midnight. */
      function snapshotForecast(now: number): void {
        if (!forecastId || new Date(now).getHours() < 20) return;
        const min = toNumber(forecastValue("j1_temp_min"));
        const max = toNumber(forecastValue("j1_temp_max"));
        if (min === null || max === null) return;
        const date = localDate(now + 24 * 3_600_000);
        if (snapshots.some((x) => x.date === date && x.min === min && x.max === max)) return;
        snapshots = [...snapshots.filter((x) => x.date !== date && x.date >= localDate(now)), { date, min, max }].slice(-3);
        ctx.state.set("forecastSnapshots", snapshots);
      }

      function outside(now: number): Outside {
        return buildOutside(now, parseHourly(forecastValue("irradiance_120h")), readOutdoor(), snapshots);
      }

      function motionNow(): boolean {
        return motionIds.some((id) => readMotion(eqOf(id)) === true);
      }

      function stayNow(): Stay | null {
        return staysId ? readStay(eqOf(staysId)) : null;
      }

      function levelTemp(level: Level): number {
        return level === "comfort" ? comfortTemp : level === "night" ? nightTemp : frostTemp;
      }

      const LOOKAHEAD_MS = 14 * 3_600_000;
      const OUTSIDE_LABEL: Record<Outside["source"], string> = {
        forecast: "prévision horaire",
        sensor: "sonde",
        snapshot: "prévision de la veille",
        blind: "estimation, aucune source",
      };
      const PREHEAT_MARGIN_MS = 15 * 60_000;
      /** A pre-heat never starts earlier than this, even when the room cannot reach the target. */
      const MAX_PREHEAT_MS = 6 * 3_600_000;
      /** Irradiance (W/m²) above which the sun is trusted to do the heating. */
      const SUN_TRUST_WM2 = 300;

      /** First instant within the look-ahead where the plan asks for more than `than`. */
      function nextRise(now: number, than: number, stay: Stay | null): { at: number; target: number } | null {
        for (let t = now + 60_000; t <= now + LOOKAHEAD_MS; t += 5 * 60_000) {
          const target = levelTemp(planAt(occCfg, t, stay));
          if (target > than) {
            // Refine to the minute.
            let at = t;
            while (at - 60_000 > now && levelTemp(planAt(occCfg, at - 60_000, stay)) > than) at -= 60_000;
            return { at, target };
          }
        }
        return null;
      }

      /** First instant within the look-ahead where the plan drops under `than`. */
      function nextDrop(now: number, than: number, stay: Stay | null): number | null {
        for (let t = now + 60_000; t <= now + LOOKAHEAD_MS; t += 60_000) {
          if (levelTemp(planAt(occCfg, t, stay)) < than) return t;
        }
        return null;
      }

      // Learning stretches.
      let stretch: { kind: "heat" | "cool"; startAt: number; startTemp: number; outdoorSum: number; sunSum: number; n: number; blind: boolean } | null = null;

      function feedLearning(now: number, temp: number | null, out: Outside, windowOpen: boolean): void {
        const states = heaterIds.map((id) => readRelayState(eqOf(id)));
        const kind = states.every((x) => x === true) ? "heat" : states.every((x) => x === false) ? "cool" : null;
        const close = (): void => {
          if (!stretch || temp === null) return;
          const s0 = stretch;
          stretch = null;
          const n = Math.max(1, s0.n);
          const st = { startAt: s0.startAt, endAt: now, startTemp: s0.startTemp, endTemp: temp, outdoor: s0.outdoorSum / n, sun: s0.sunSum / n };
          const learned =
            s0.blind ? null : s0.kind === "cool" ? learnFromCooling(model, st) : learnFromHeating(model, st);
          if (!learned) return;
          const before = model;
          model = learned;
          ctx.state.set("model", model);
          // Journal only what moves the needle; the state keeps every step.
          const first = before.gainSamples + before.tauSamples === 0;
          if (
            !first &&
            Math.abs(model.gain - before.gain) < 0.2 &&
            Math.abs(model.tau - before.tau) < 1 &&
            Math.abs(model.solar - before.solar) < 0.1
          )
            return;
          ctx.log(
            `Apprentissage : la pièce gagne ${round1(model.gain)} °C/h tous radiateurs allumés, inertie ${round1(model.tau)} h, ` +
              `soleil +${round1(model.solar)} °C/h à 1000 W/m² ` +
              `(${model.gainSamples} chauffe(s), ${model.tauSamples} refroidissement(s), ${model.solarSamples} ensoleillement(s) observés)`,
          );
        };
        if (temp === null || kind === null || windowOpen) {
          close();
          stretch = null;
          return;
        }
        if (stretch && stretch.kind !== kind) close();
        if (!stretch) {
          stretch = { kind, startAt: now, startTemp: temp, outdoorSum: 0, sunSum: 0, n: 0, blind: false };
          return;
        }
        // Skip the first minutes of a stretch: heaters stay warm after a cut, sensors lag.
        if (stretch.n === 0 && now - stretch.startAt < HEAT_SETTLE_MS) return;
        if (stretch.n === 0) {
          stretch.startAt = now;
          stretch.startTemp = temp;
        }
        stretch.outdoorSum += out.outdoorAt(now);
        stretch.n++;
        stretch.sunSum += out.sunAt(now);
        // Without an hourly forecast the sun is unknown: a daytime stretch teaches nothing reliable.
        const hour = new Date(now).getHours();
        if (out.source !== "forecast" && hour >= 9 && hour < 18) stretch.blind = true;
        // Close long stretches so the model keeps learning through a cold night.
        if (now - stretch.startAt >= 3 * 3_600_000 && now - stretch.startAt >= MIN_STRETCH_MS) {
          close();
          stretch = { kind, startAt: now, startTemp: temp, outdoorSum: 0, sunSum: 0, n: 0, blind: false };
        }
      }

      function summaryFor(v: Verdict, target: number, why: string, stay: Stay | null): string {
        if (mode === "comfort") return `Confort forcé ${comfortTemp} °C jusqu'à minuit`;
        if (why === "window") return "Fenêtre ouverte — chauffage coupé";
        if (why === "mute") return "Sonde muette — radiateurs rendus";
        if (guestNow) return guestNow.text;
        if (preheat) return `Préchauffe → ${preheat.target} °C à ${hm(preheat.until)}`;
        if (why === "coast") return "Roue libre — l'inertie suffit";
        if (why === "sun") return "Soleil prévu — radiateurs en attente";
        const phaseText: Partial<Record<Phase, string>> = {
          arrive: `Confort ${target} °C — arrivée attendue`,
          present: `Confort ${target} °C — présent`,
          dayoff: `Congé détecté — ${target} °C`,
          left: `Parti — ${target} °C`,
          sustained: `Présence — ${target} °C`,
          roomIdle: `Pièce vide — ${target} °C`,
        };
        if (phaseText[v.phase]) return phaseText[v.phase]!;
        if (source === "stays") {
          if (v.level === "away") {
            return stay?.arrival && stay.arrival > Date.now()
              ? `Vide — arrivée ${new Date(stay.arrival).toLocaleDateString("fr-FR", { day: "2-digit", month: "2-digit" })} ${hm(stay.arrival)}`
              : `Logement vide — ${target} °C`;
          }
          return v.level === "night" ? `Séjour : nuit ${target} °C` : `Séjour : jour ${target} °C`;
        }
        if (v.level === "night") return `Nuit ${target} °C`;
        if (v.level === "comfort") return source === "daynight" ? `Jour ${target} °C` : `Confort ${target} °C`;
        return `Absent — ${target} °C`;
      }

      // ── Guest thermostat (spec 005) ───────────────────────

      /** The bounds a guest's setpoint can never leave, whatever the device says. */
      const GUEST_MIN_C = 17;
      const GUEST_MAX_C = 22;
      const GUEST_STATUS_EVERY_MS = 60_000;
      const GUEST_LOOKBACK_MS = 48 * 3_600_000;

      function dateLabel(t: number): string {
        return `${new Date(t).toLocaleDateString("fr-FR", { day: "2-digit", month: "2-digit" })} ${hm(t)}`;
      }

      /** Closes the opening when its stay is over or replaced. An unreadable stay is unknown, not another one. */
      function guestRefresh(now: number, stay: Stay | null): void {
        if (!guestId) return;
        guestOpenFromHeat(now, stay);
        if (!guestOpen) return;
        let text: string | null = null;
        if (now >= guestOpen.departure) text = "Départ : fin du pilotage voyageur";
        else if (stay !== null && stay.arrival !== guestOpen.arrival) text = "Séjour modifié : fin du pilotage voyageur";
        if (text === null) {
          if (stay !== null && stay.departure !== null && stay.departure !== guestOpen.departure) {
            guestOpen = { arrival: guestOpen.arrival, departure: stay.departure };
            save("guestOpen", guestOpen);
          }
          return;
        }
        guestOpen = null;
        guestWishLogged = "";
        guestIgnoredLogged = false;
        save("guestOpen", null);
        ctx.log(text);
      }

      /** The guest's wish, or null when there is none or it was given in another stay. */
      function guestWish(stay: Stay): { kind: "comfort"; setpoint: number } | { kind: "frost" } | null {
        const eq = eqOf(guestId);
        if (!eq) return null;
        const value = (alias: string): unknown => eq.dataBindings.find((b) => b.alias === alias)?.value;
        const stamp = parseStayDate(value("guestStay"));
        if (stamp === null || stay.arrival === null || stamp !== stay.arrival) return null;
        const own = toNumber(value("propertyId"));
        const lodging = toNumber(eqOf(staysId)?.dataBindings.find((b) => b.alias === "propertyId")?.value);
        if (own === null || lodging === null || own !== lodging) return null;
        const wish = value("guestMode");
        if (wish === "frost") return { kind: "frost" };
        if (wish !== "comfort") return null;
        const asked = toNumber(value("guestSetpoint"));
        const setpoint = Math.min(Math.max(asked ?? comfortTemp, GUEST_MIN_C), GUEST_MAX_C, maxTemp - hysteresis);
        return { kind: "comfort", setpoint };
      }

      /** What the guest drives right now, or null when the plan owns the room. */
      function guestDrive(now: number, stay: Stay | null): { target: number; text: string } | null {
        if (!guestId || !stay || mode !== "auto" || !stay.occupied) return null;
        if (stay.departure !== null && now >= stay.departure) return null;
        const wish = guestWish(stay);
        const ownOpen =
          guestOpen !== null && now < guestOpen.departure && stay.arrival === guestOpen.arrival;
        if (!wish && !ownOpen) return null;
        const key = wish ? (wish.kind === "comfort" ? `comfort:${wish.setpoint}` : "frost") : "none";
        if (key !== guestWishLogged) {
          guestWishLogged = key;
          if (wish) ctx.log(wish.kind === "comfort" ? `Voyageur : consigne ${fr(wish.setpoint)} °C` : "Voyageur : hors gel");
        }
        if (wish === null) return { target: comfortTemp, text: `Voyageur : confort ${fr(comfortTemp)} °C` };
        if (wish.kind === "frost") return { target: frostTemp, text: "Voyageur : hors gel" };
        return { target: wish.setpoint, text: `Voyageur : ${fr(wish.setpoint)} °C` };
      }

      /** A wish the owner's pill overrides is said once, so a guest's silence has an explanation. */
      function guestNoteIgnored(stay: Stay | null): void {
        if (!guestId || stay === null) return;
        if (mode === "auto" || !stay.occupied || guestWish(stay) === null) {
          if (mode === "auto") guestIgnoredLogged = false;
          return;
        }
        if (guestIgnoredLogged) return;
        guestIgnoredLogged = true;
        ctx.log(`Souhait voyageur ignoré : mode ${mode === "off" ? "Pause" : mode === "frost" ? "Absent" : "Confort"}`);
      }

      /** The house had to heat: a relay the recipe closed itself, within 48 h before the stay or during it. */
      function guestOpenFromHeat(now: number, stay: Stay | null): void {
        if (!guestId || guestOpen || lastHeatedAt === null || !stay) return;
        if (stay.arrival === null || stay.departure === null || now >= stay.departure) return;
        if (lastHeatedAt < stay.arrival - GUEST_LOOKBACK_MS || lastHeatedAt >= stay.departure) return;
        guestOpen = { arrival: stay.arrival, departure: stay.departure };
        save("guestOpen", guestOpen);
        ctx.log(`Chauffe constatée : pilotage voyageur ouvert jusqu'au ${dateLabel(stay.departure)}`);
      }

      /** Tells the guest thermostat what the room does: on change only, at most once a minute. */
      async function guestStatus(now: number, target: number, windowCut: boolean): Promise<void> {
        if (!guestId) return;
        const payload = JSON.stringify({
          preheated: guestOpen !== null,
          heating: heaterIds.some((id) => readRelayState(eqOf(id)) === true),
          target,
          cut: windowCut ? "window" : null,
          ownerMode: mode,
        });
        if (payload === guestStatusJson || now - guestStatusAt < GUEST_STATUS_EVERY_MS) return;
        const previous = guestStatusJson;
        guestStatusJson = payload;
        guestStatusAt = now;
        try {
          const result = await ctx.dispatchOrder(guestId, "thermostat_status", payload);
          if (result.success) {
            warned.delete("guest-status");
            return;
          }
          warnOnce("guest-status", `Thermostat voyageur : état refusé (${result.error ?? "raison inconnue"})`);
        } catch (err: unknown) {
          warnOnce("guest-status", `Thermostat voyageur : état non transmis (${messageOf(err)})`);
        }
        guestStatusJson = previous;
      }

      async function driveTick(now: number, temp: number | null, windowOpen: boolean): Promise<void> {
        snapshotForecast(now);
        const out = outside(now);
        const stay = stayNow();
        if (source === "stays" && stay === null) {
          // Unknown is not empty: leave the relays as they are until the stay is readable.
          warnOnce("stay-unknown", "Séjours : aucune valeur lisible — rien n'est commandé en attendant");
          return;
        }
        warned.delete("stay-unknown");

        if (mode === "comfort" && comfortUntil !== null && now >= comfortUntil) {
          mode = "auto";
          comfortUntil = null;
          ctx.state.delete("comfortUntil");
          publish("mode", mode);
          ctx.log("Fin du confort forcé — retour en automatique");
          if (!driven) await release("fin du confort forcé");
        }

        guestRefresh(now, stay);
        const guest = guestDrive(now, stay);
        guestNow = guest;

        const verdict: Verdict =
          mode === "comfort" || guest
            ? { level: "comfort", phase: "plan", nextCheckAt: null, events: [] }
            : occupancy.tick({
                now,
                motionNow: motionNow(),
                stay,
                // Only today's pre-heat says when the day started: an older one would make last Friday's motion count.
                preheatStartedAt: lastPreheatStart !== null && lastPreheatStart >= startOfDay(now) ? lastPreheatStart : null,
              });
        for (const e of verdict.events) ctx.log(e.text, e.level);
        save("occupancy", occupancy.snapshot());

        let target = guest ? guest.target : levelTemp(verdict.level);
        const planned = levelTemp(planAt(occCfg, now, stay));

        // Pre-heat: the plan is about to ask for more than the room has.
        if (preheat && now >= preheat.until) preheat = null;
        // The plan moved (stay cancelled or pushed back): stop heating for a rise that is gone.
        if (preheat && levelTemp(planAt(occCfg, preheat.until, stay)) < preheat.target) {
          ctx.log(`Préchauffe annulée : le plan ne demande plus ${preheat.target} °C à ${hm(preheat.until)}`);
          preheat = null;
        }
        // The guest holds a constant target until departure: nothing to get ready for.
        if (guest) preheat = null;
        let preheatDueAt: number | null = null;
        if (mode === "auto" && temp !== null && !preheat && !guest) {
          const rise = nextRise(now, Math.max(planned, target), stay);
          if (rise) {
            const reach = timeToReach(model, temp, rise.target, now, out.outdoorAt, out.sunAt);
            const need = Math.min(reach, MAX_PREHEAT_MS);
            // Shown rounded down to 5 min so the tile text does not change every tick.
            if (need > 0) {
              preheatDueAt = Math.floor((rise.at - need - PREHEAT_MARGIN_MS) / 300_000) * 300_000;
            }
            if (now + need + PREHEAT_MARGIN_MS >= rise.at) {
              preheat = { until: rise.at, target: rise.target, startedAt: now };
              lastPreheatStart = now;
              ctx.state.set("lastPreheatStart", now);
              ctx.log(
                `Préchauffe : ${round1(temp)} °C dedans, ${round1(out.outdoorAt(now))} °C dehors (${OUTSIDE_LABEL[out.source]}) → ` +
                  `${rise.target} °C à ${hm(rise.at)}${Number.isFinite(reach) ? `, ${Math.round(need / 60_000)} min estimées` : ", au maximum"}`,
              );
            }
          }
        }
        save("preheat", preheat);
        if (preheat) target = Math.max(target, preheat.target);

        let why = "";
        let want: boolean;
        if (temp === null) {
          // Mute sensor: nothing to regulate on. Radiators get their own
          // thermostats back — cold is the failure, not the kWh.
          warnOnce("drive-mute", `Sonde « ${nameOf(sensorId)} » muette — radiateurs rendus à leur thermostat`);
          want = true;
          why = "mute";
        } else {
          warned.delete("drive-mute");
          want = heating ? temp < target + 0.2 : temp < target - 0.3;

          // Coasting: let the room's inertia carry it to a lower target.
          const plannedTarget = target === planned && !preheat && mode === "auto" && !guest;
          const drop = plannedTarget ? nextDrop(now, target, stay) : null;
          const allowed =
            drop !== null &&
            (source === "schedule" ? minuteOfDay(now) >= coastFrom : drop - now <= coastMaxMs);
          if (!allowed || temp < target - 1) coasting = false;
          else if (!coasting && temp >= target - 0.4 && coastTo(model, temp, now, drop!, out.outdoorAt, out.sunAt) >= target - 1) {
            coasting = true;
            ctx.log(`Roue libre : l'inertie tient ≥ ${round1(target - 1)} °C jusqu'à ${hm(drop!)}`);
          }
          if (coasting) {
            want = false;
            why = "coast";
          }

          // Sun expected within the hour: let it do the work.
          if (want && !preheat && temp >= target - 0.6 && out.sunAt(now + 3_600_000) >= SUN_TRUST_WM2) {
            want = false;
            why = "sun";
          }
          if (temp >= maxTemp) want = false;
        }

        const frostFloor = temp !== null && temp <= frostTemp;
        if (windowOpen && !frostFloor) {
          want = false;
          why = "window";
        }

        const prevHeating = heating;
        if (want !== heating) {
          heating = want;
          save("heating", heating);
        }
        const ordersBefore = onOrders;
        for (const id of heaterIds) await applyTarget(id, want ? "on" : "off", now);
        // Radiators handed back to their own thermostat (mute sensor) were not closed to heat.
        if (guestId && want && why !== "mute" && onOrders > ordersBefore) {
          lastHeatedAt = now;
          save("lastHeatedAt", now);
          guestOpenFromHeat(now, stay);
        }
        persist();
        // "mute" fails open: the relays are on, but not because the recipe judged the room cold.
        watchFault(now, temp, target, want && why !== "mute" && why !== "coast" && why !== "sun", prevHeating, windowOpen);

        feedLearning(now, temp, out, windowOpen);

        publish("target", target);
        await guestStatus(now, target, why === "window");
        // A raised fault overrides heating/idle, never a window cut or a sensor fault.
        const faulty = fault !== null && !why;
        publish("status", faulty ? "fault" : why || (want ? "heating" : "idle"));
        const base = (faulty ? "Radiateur sans effet — " : "") + summaryFor(verdict, target, why, stay);
        const dueShown = preheatDueAt !== null && preheatDueAt > now && !preheat && !why;
        const waitingArrival = source === "stays" && verdict.level === "away" && !!stay?.arrival && stay.arrival > now;
        publish("summary", dueShown ? preheatSummary(preheatDueAt!, now, base, waitingArrival ? stay!.arrival! : null) : base);
        const countdown = verdict.nextCheckAt ?? preheat?.until ?? null;
        if (countdown !== null && countdown > now) publish("timerExpiresAt", new Date(countdown).toISOString());
        else if (published.get("timerExpiresAt") !== undefined) {
          published.delete("timerExpiresAt");
          ctx.state.delete("timerExpiresAt");
        }
      }

      // ── Evaluation ────────────────────────────────────────

      async function evaluateInner(): Promise<void> {
        const now = Date.now();
        const temp = readTemp(now);

        if (temp === null) {
          warnOnce(
            "temp-mute",
            `Sonde « ${nameOf(sensorId)} » : aucune mesure exploitable (alias ${tempAlias() ?? "introuvable"})`,
          );
        } else {
          warned.delete("temp-mute");
        }
        publish("temperature", temp);

        // Only sample a room whose heating is free to answer: capping, frost
        // mode and the paused mode all cool it for reasons of their own.
        const suspended = mode !== "auto" || holding === "cap" || (driven && !heating && dropCutAt === null);
        if (!suspended) recordSample(now, temp);
        const contacts = readContacts(now);
        const drop = contacts === true ? false : evaluateDrop(now, temp, suspended);
        const windowOpen = contacts === true || drop;

        const stayRead = guestId ? stayNow() : null;
        guestRefresh(now, stayRead);
        guestNoteIgnored(stayRead);

        if (mode === "off") {
          if (heaterIds.some((id) => commanded.get(id) === "off")) {
            await release("recette en pause");
          }
          publish("status", "paused");
          publish("summary", "Pause — radiateurs rendus");
          await guestStatus(now, frostTemp, false);
          return;
        }

        if (mode === "frost") {
          await frostTick(now, temp, windowOpen);
          publish("summary", `Absent — hors-gel ${frostTemp} °C`);
          await guestStatus(now, frostTemp, false);
          return;
        }

        if (driven || mode === "comfort") {
          await driveTick(now, temp, windowOpen);
          return;
        }

        await autoTick(now, temp, windowOpen);
        publish(
          "summary",
          holding === "cap"
            ? `Plafond atteint — coupé (${maxTemp} °C)`
            : holding === "window"
              ? "Fenêtre ouverte — chauffage coupé"
              : `Plafond ${maxTemp} °C`,
        );
      }

      async function evaluate(): Promise<void> {
        if (stopped || running) return;
        running = true;
        try {
          await evaluateInner();
        } catch (err: unknown) {
          ctx.log(`Erreur d'évaluation : ${messageOf(err)}`, "error");
        } finally {
          running = false;
        }
      }

      // ── Wiring ────────────────────────────────────────────

      const watched = new Set<string>([sensorId, ...heaterIds, ...windowIds, ...motionIds, staysId, guestId].filter(Boolean));
      unsubs.push(
        ctx.eventBus.onType("equipment.data.changed", (event) => {
          const id = String(event.equipmentId ?? "");
          if (!watched.has(id)) return;
          void evaluate();
        }),
      );

      const ticker = setInterval(() => void evaluate(), TICK_MS);

      publish("mode", mode);
      const detection = windowIds.length
        ? `${windowIds.length} contact(s) d'ouverture`
        : dropEnabled
          ? `chute de ${dropDelta} °C en ${ctx.helpers.formatDuration(dropWindowMs)}` +
            (slowEnabled ? `, chute lente de ${slowDropDelta} °C en ${ctx.helpers.formatDuration(slowDropWindowMs)}` : "")
          : "aucune";
      if (driven) {
        const what =
          source === "schedule"
            ? `horaires ${hm(atMinute(Date.now(), occCfg.workStart))}–${hm(atMinute(Date.now(), occCfg.workEnd))}`
            : source === "stays"
              ? `séjours « ${staysId ? nameOf(staysId) : "?"} »`
              : `jour/nuit (nuit ${hm(atMinute(Date.now(), occCfg.nightStart))}–${hm(atMinute(Date.now(), occCfg.nightEnd))})`;
        ctx.log(
          `Chauffage intelligent : ${what}, confort ${comfortTemp} °C` +
            (source === "schedule" ? "" : `, nuit ${nightTemp} °C`) +
            `, absence ${frostTemp} °C, ${motionIds.length} détecteur(s) de présence, ` +
            `modèle ${round1(model.gain)} °C/h · ${round1(model.tau)} h · soleil ${round1(model.solar)}`,
        );
      }
      ctx.log(
        `Recette démarrée — plafond ${maxTemp} °C (retour à ${round1(maxTemp - hysteresis)} °C), ` +
          `sonde « ${nameOf(sensorId)} », ${heaterIds.length} relais, ` +
          `fenêtre : ${detection}, mode ${mode}`,
      );
      void evaluate();

      return {
        stop(): void {
          stopped = true;
          clearInterval(ticker);
          for (const unsub of unsubs) {
            try {
              unsub();
            } catch {
              /* teardown must never throw */
            }
          }
          unsubs.length = 0;

          // Deliberately the opposite of the water-heater recipe: a heater the
          // recipe is holding open must not stay open once the recipe is gone.
          // A disabled or deleted instance would otherwise leave a paying guest
          // with no heating and nothing in the journal to explain it. On a mere
          // update the successor re-cuts within a tick, which costs one order.
          const held = heaterIds.filter((id) => commanded.get(id) === "off");
          for (const id of held) {
            commanded.delete(id);
            void send(id, "on", true).catch(() => undefined);
          }
          holding = null;
          persist();
          ctx.log(
            held.length > 0
              ? `Recette arrêtée — chauffage rendu (${held.length} relais)`
              : "Recette arrêtée",
          );
        },

        onAction(action: string, payload?: Record<string, unknown>): void {
          if (action !== "set_mode") return;
          const next = readMode(payload?.mode);
          if (next === mode) return;
          const previous = mode;
          mode = next;
          publish("mode", mode);
          breakFaultRun();

          // Leaving frost hands the heaters back: the place is about to be
          // occupied again, and a guest arriving to dead radiators is exactly
          // the call this recipe exists to avoid.
          if (mode === "comfort") {
            const midnight = new Date();
            midnight.setHours(24, 0, 0, 0);
            comfortUntil = midnight.getTime();
            ctx.state.set("comfortUntil", comfortUntil);
          } else {
            comfortUntil = null;
            ctx.state.delete("comfortUntil");
          }
          preheat = null;
          coasting = false;
          const handBack = previous === "frost" || mode === "off" || (previous === "comfort" && !driven);
          if (handBack || mode === "frost") frostHeating = false;
          drive.clear();
          graceUntil.clear();

          ctx.log(
            mode === "comfort"
              ? `Confort forcé ${comfortTemp} °C jusqu'à minuit`
              : mode === "auto"
              ? driven
                ? "Mode automatique"
                : `Mode plafond (${maxTemp} °C)`
              : mode === "frost"
                ? `Mode hors-gel (${frostTemp} °C, logement vide)`
                : "Recette en pause",
          );
          persist();

          // Sequenced, not fired side by side: the hand-back and the first
          // evaluation of the new mode both order relays, and running them
          // concurrently would race over the same one.
          void (async () => {
            if (handBack) {
              await release(mode === "off" ? "recette en pause" : driven ? "retour en automatique" : "retour en mode plafond");
            }
            await evaluate();
          })();
        },
      };
    },
  };
}
