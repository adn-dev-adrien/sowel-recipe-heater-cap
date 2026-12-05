// Spec 005 — the guest drives a room once a pre-heat had to heat for the stay.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRecipe } from "./index.js";

interface Binding { alias: string; category?: string; value?: unknown; lastUpdated?: string | null }
interface Eq {
  id: string;
  name: string;
  type: string;
  dataBindings: Binding[];
  orderBindings: Array<{ alias: string; category?: string; type?: string }>;
}

const parseDuration = (value: unknown): number => {
  if (typeof value === "number") return value;
  const m = String(value).match(/^(\d+)\s*(s|m|h)$/);
  if (!m) throw new Error(`Invalid duration: ${String(value)}`);
  return Number(m[1]) * (m[2] === "s" ? 1000 : m[2] === "m" ? 60_000 : 3_600_000);
};

const heater = (): Eq => ({
  id: "h1", name: "h1", type: "switch",
  dataBindings: [{ alias: "state", category: "light_state", value: "OFF" }],
  orderBindings: [{ alias: "state", category: "light_toggle", type: "boolean" }],
});
const sensor = (id: string, t: number): Eq => ({
  id, name: id, type: "sensor",
  dataBindings: [{ alias: "temperature", category: "temperature", value: t }],
  orderBindings: [],
});
const contact = (): Eq => ({
  id: "win", name: "win", type: "sensor",
  dataBindings: [{ alias: "contact", category: "contact_window", value: true }],
  orderBindings: [],
});
const pir = (): Eq => ({
  id: "pir", name: "pir", type: "sensor",
  dataBindings: [{ alias: "occupancy", category: "motion", value: false }],
  orderBindings: [],
});

const at = (d: number, h: number, m = 0): number => new Date(2026, 11, d, h, m).getTime();
const iso = (t: number): string => new Date(t).toISOString();

const ARRIVAL = at(6, 16, 0);
const DEPARTURE = at(9, 10, 0);

const BASE = {
  zone: "z", heaters: ["h1"], sensor: "room", source: "stays", stays: "stays", guestThermostat: "guest",
  comfortTemp: 20, nightTemp: 17, frostTemp: 7, maxTemp: 24, outdoorSensor: "out",
};

function setup(opts: {
  now: number;
  temp?: number;
  occupied?: boolean;
  arrival?: number;
  departure?: number;
  open?: boolean;
  wish?: { mode?: string; setpoint?: unknown; stay?: number | null };
  stayProperty?: number | null;
  guestProperty?: number;
  lastHeatedAt?: number;
  heating?: boolean;
  params?: Record<string, unknown>;
  extra?: Eq[];
}) {
  vi.setSystemTime(opts.now);
  const h1 = heater();
  const room = sensor("room", opts.temp ?? 19);
  const arrival = opts.arrival ?? ARRIVAL;
  const stays: Eq = {
    id: "stays", name: "Séjours", type: "sensor",
    dataBindings: [
      { alias: "occupied", value: opts.occupied ?? true },
      { alias: "arrival", value: iso(arrival) },
      { alias: "departure", value: iso(opts.departure ?? DEPARTURE) },
      ...(opts.stayProperty === null ? [] : [{ alias: "propertyId", value: opts.stayProperty ?? 1 }]),
    ],
    orderBindings: [],
  };
  const guest: Eq = {
    id: "guest", name: "Thermostat chambre", type: "sensor",
    dataBindings: [
      { alias: "guestMode", value: opts.wish?.mode ?? "" },
      { alias: "guestSetpoint", value: opts.wish?.setpoint ?? null },
      { alias: "guestStay", value: opts.wish?.stay === null ? "" : iso(opts.wish?.stay ?? arrival) },
      { alias: "propertyId", value: opts.guestProperty ?? 1 },
    ],
    orderBindings: [{ alias: "thermostat_status", type: "text" }],
  };
  const byId = new Map([h1, room, stays, guest, sensor("out", 4), ...(opts.extra ?? [])].map((e) => [e.id, e]));
  const state = new Map<string, unknown>();
  if (opts.open) state.set("guestOpen", { arrival, departure: opts.departure ?? DEPARTURE });
  if (opts.heating) {
    state.set("heating", true);
    h1.dataBindings[0].value = "ON";
  }
  if (opts.lastHeatedAt !== undefined) state.set("lastHeatedAt", opts.lastHeatedAt);
  state.set("model", { gain: 3.3, tau: 16, gainSamples: 5, tauSamples: 5 });
  const logs: string[] = [];
  const orders: Array<Record<string, unknown>> = [];
  const ctx = {
    eventBus: { onType: () => () => undefined },
    equipmentManager: { getById: (id: string) => byId.get(id) ?? null, getByIdWithDetails: (id: string) => byId.get(id) ?? null },
    zoneManager: { getById: (id: string) => ({ id, name: "Chambre" }) },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    state: {
      get: (k: string) => state.get(k) ?? null,
      set: (k: string, v: unknown) => void state.set(k, v),
      delete: (k: string) => void state.delete(k),
      clear: () => state.clear(),
    },
    log: (message: string) => void logs.push(message),
    helpers: { parseDuration, formatDuration: (ms: number) => `${Math.round(ms / 60_000)}min` },
    dispatchOrder: async (id: string, alias: string, value: unknown) => {
      if (id === "guest") {
        orders.push(JSON.parse(String(value)));
        return { success: true };
      }
      const b = byId.get(id)?.dataBindings.find((x) => x.alias === alias);
      if (b) b.value = value === true || value === "ON" ? "ON" : "OFF";
      return { success: true };
    },
  };
  const params = { ...BASE, ...(opts.params ?? {}) };
  const handle = createRecipe().createInstance(params, ctx as never);
  const set = (eq: Eq, alias: string, value: unknown): void => {
    eq.dataBindings.find((b) => b.alias === alias)!.value = value;
  };
  return { h1, room, stays, guest, state, logs, orders, handle, ctx, params, set };
}

const advance = (ms: number): Promise<void> => vi.advanceTimersByTimeAsync(ms);
const on = (e: Eq): boolean => e.dataBindings[0].value === "ON";

describe("validate (guest thermostat)", () => {
  const guest: Eq = {
    id: "guest", name: "Thermostat", type: "sensor",
    dataBindings: [{ alias: "guestMode", value: "" }],
    orderBindings: [{ alias: "thermostat_status" }],
  };
  const stays: Eq = { id: "stays", name: "Séjours", type: "sensor", dataBindings: [], orderBindings: [] };
  const valid = (params: Record<string, unknown>, eqs: Eq[] = [guest]) => () => {
    const byId = new Map([heater(), sensor("room", 18), stays, ...eqs].map((e) => [e.id, e]));
    createRecipe().validate(params, {
      equipmentManager: { getById: (id: string) => byId.get(id) ?? null, getByIdWithDetails: (id: string) => byId.get(id) ?? null },
      helpers: { parseDuration, formatDuration: String },
    } as never);
  };

  it("accepts a guest thermostat with the stays source", () => expect(valid(BASE)).not.toThrow());
  it("accepts the recipe without the slot", () => expect(valid({ ...BASE, guestThermostat: undefined })).not.toThrow());
  it("refuses an equipment that is not a guest thermostat", () => {
    const plain: Eq = { ...guest, dataBindings: [], orderBindings: [] };
    expect(valid(BASE, [plain])).toThrow("Pas un thermostat voyageur");
    const noOrder: Eq = { ...guest, orderBindings: [] };
    expect(valid(BASE, [noOrder])).toThrow("Pas un thermostat voyageur");
    expect(valid(BASE, [])).toThrow("Pas un thermostat voyageur");
  });
  it("refuses the slot with another source", () => {
    expect(valid({ ...BASE, source: "daynight" })).toThrow("Thermostat voyageur : seulement avec la source Séjours");
    expect(valid({ ...BASE, source: "cap" })).toThrow("seulement avec la source Séjours");
  });
});

describe("rule 1 — the house had to heat: a relay the recipe closed", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("a summer arrival (room already warm) never opens it", async () => {
    const t = setup({ now: at(6, 8, 0), temp: 22, occupied: false });
    await advance(9 * 3_600_000);
    expect(t.state.get("guestOpen") ?? null).toBeNull();
    expect(t.logs.some((l) => l.startsWith("Chauffe constatée"))).toBe(false);
    t.set(t.stays, "occupied", true);
    await advance(60_000);
    expect(t.state.get("guestOpen") ?? null).toBeNull();
    expect(t.orders.at(-1)).toMatchObject({ preheated: false, target: 20 });
    t.handle.stop();
  });

  it("a winter arrival opens it from the pre-heat's start to departure", async () => {
    const t = setup({ now: at(6, 8, 0), temp: 12, occupied: false });
    await advance(30_000);
    expect(t.state.get("guestOpen") ?? null).toBeNull();
    await advance(5 * 3_600_000);
    expect(t.state.get("guestOpen")).toEqual({ arrival: ARRIVAL, departure: DEPARTURE });
    expect(t.logs).toContain("Chauffe constatée : pilotage voyageur ouvert jusqu'au 09/12 10:00");
    const last = t.orders.at(-1)!;
    expect(last.preheated).toBe(true);
    t.handle.stop();
  });

  it("mid-season: 19.9 °C for a 20 °C target closes no relay and opens nothing", async () => {
    const t = setup({ now: at(6, 8, 0), temp: 20.1, occupied: false, params: { comfortTemp: 20 } });
    await advance(9 * 3_600_000);
    expect(t.state.get("guestOpen") ?? null).toBeNull();
    expect(t.state.get("lastHeatedAt") ?? null).toBeNull();
    t.handle.stop();
  });

  it("back-to-back stays: a relay closed 30 h before the arrival opens it at arrival", async () => {
    const t = setup({ now: ARRIVAL - 3_600_000, temp: 21, occupied: false, lastHeatedAt: ARRIVAL - 30 * 3_600_000 });
    await advance(60_000);
    expect(t.state.get("guestOpen")).toEqual({ arrival: ARRIVAL, departure: DEPARTURE });
    t.handle.stop();
  });

  it("back-to-back stays: a relay closed 50 h before the arrival does not", async () => {
    const t = setup({ now: ARRIVAL - 3_600_000, temp: 21, occupied: false, lastHeatedAt: ARRIVAL - 50 * 3_600_000 });
    await advance(60_000);
    expect(t.state.get("guestOpen") ?? null).toBeNull();
    t.handle.stop();
  });

  it("a manual press on a relay does not count", async () => {
    const t = setup({ now: at(7, 12, 0), temp: 21 });
    await advance(60_000);
    t.set(t.h1, "state", "ON");
    await advance(10 * 60_000);
    expect(t.state.get("lastHeatedAt") ?? null).toBeNull();
    expect(t.state.get("guestOpen") ?? null).toBeNull();
    t.handle.stop();
  });

  it("radiators handed back for a mute sensor do not count", async () => {
    const t = setup({ now: at(7, 12, 0), temp: 21 });
    t.set(t.room, "temperature", undefined);
    await advance(10 * 60_000);
    expect(t.state.get("lastHeatedAt") ?? null).toBeNull();
    expect(t.state.get("guestOpen") ?? null).toBeNull();
    t.handle.stop();
  });

  it("a cancelled or changed stay clears it", async () => {
    const t = setup({ now: at(6, 20, 0), open: true });
    await advance(60_000);
    expect(t.state.get("guestOpen")).not.toBeNull();
    t.set(t.stays, "arrival", iso(at(12, 16, 0)));
    t.set(t.stays, "departure", iso(at(14, 10, 0)));
    await advance(60_000);
    expect(t.state.get("guestOpen") ?? null).toBeNull();
    expect(t.logs).toContain("Séjour modifié : fin du pilotage voyageur");
    t.handle.stop();
  });

  it("an unreadable stay does not clear it", async () => {
    const t = setup({ now: at(6, 20, 0), open: true });
    await advance(60_000);
    for (const b of t.stays.dataBindings) b.value = undefined;
    await advance(120_000);
    expect(t.state.get("guestOpen")).not.toBeNull();
    t.handle.stop();
  });

  it("a morning rise during the stay that had to heat opens it too", async () => {
    // The room is warm enough at arrival and in the evening; the night lets it cool.
    const t = setup({ now: at(6, 22, 0), temp: 18 });
    await advance(30_000);
    expect(t.state.get("guestOpen") ?? null).toBeNull();
    await advance(6 * 3_600_000);
    expect(t.state.get("guestOpen") ?? null).toBeNull();
    t.set(t.room, "temperature", 15);
    await advance(2 * 3_600_000);
    expect(t.state.get("guestOpen")).toEqual({ arrival: ARRIVAL, departure: DEPARTURE });
    t.handle.stop();
  });
});

describe("rule 2 — when the guest's wish is honoured", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const noon = at(7, 12, 0);

  const target = async (opts: Parameters<typeof setup>[0]) => {
    const t = setup(opts);
    await advance(1_000);
    const v = t.state.get("target");
    t.handle.stop();
    return { v, summary: t.state.get("summary"), logs: t.logs };
  };

  it("honours a comfort wish given in this stay", async () => {
    const r = await target({ now: noon, open: true, wish: { mode: "comfort", setpoint: 21 } });
    expect(r.v).toBe(21);
    expect(r.summary).toBe("Voyageur : 21 °C");
    expect(r.logs).toContain("Voyageur : consigne 21 °C");
  });
  it("ignores it when the room is not occupied", async () => {
    expect((await target({ now: noon, open: true, occupied: false, wish: { mode: "comfort", setpoint: 21 } })).v).toBe(20);
  });
  it("honours a wish on a room without its own opening (lodging-wide opening)", async () => {
    expect((await target({ now: noon, temp: 21, wish: { mode: "comfort", setpoint: 21 } })).v).toBe(21);
  });
  it("ignores the wish of a thermostat of another property", async () => {
    expect((await target({ now: noon, open: true, guestProperty: 2, wish: { mode: "comfort", setpoint: 21 } })).v).toBe(20);
    expect((await target({ now: noon, guestProperty: 2, wish: { mode: "comfort", setpoint: 21 } })).v).toBe(20);
  });
  it("fails closed when the stays equipment has no propertyId", async () => {
    expect((await target({ now: noon, open: true, stayProperty: null, wish: { mode: "comfort", setpoint: 21 } })).v).toBe(20);
  });
  it("a room with no wish and no own opening keeps its plan", async () => {
    expect((await target({ now: at(7, 2, 0), temp: 21 })).v).toBe(17);
  });
  it("ignores a wish stamped with another stay's arrival", async () => {
    const r = await target({ now: at(7, 2, 0), open: true, wish: { mode: "comfort", setpoint: 21, stay: at(1, 16, 0) } });
    expect(r.v).toBe(20); // no wish yet: comfort even at night (decision C)
    expect(r.summary).toBe("Voyageur : confort 20 °C");
  });
  it("ignores a wish with no stamp", async () => {
    expect((await target({ now: noon, open: true, wish: { mode: "comfort", setpoint: 21, stay: null } })).v).toBe(20);
  });

  it("is ignored when the owner's pill is not auto", async () => {
    for (const [mode, label] of [["off", "Pause"], ["frost", "Absent"], ["comfort", "Confort"]] as const) {
      const t = setup({ now: noon, open: true, wish: { mode: "comfort", setpoint: 21 } });
      await advance(1_000);
      expect(t.state.get("target")).toBe(21);
      t.handle.onAction!("set_mode", { mode });
      await advance(1_000);
      expect(t.logs).toContain(`Souhait voyageur ignoré : mode ${label}`);
      expect(t.logs.filter((l) => l.startsWith("Souhait voyageur ignoré")).length).toBe(1);
      expect(String(t.state.get("summary"))).not.toMatch(/^Voyageur/);
      t.handle.onAction!("set_mode", { mode: "auto" });
      await advance(1_000);
      expect(t.state.get("target")).toBe(21);
      t.handle.stop();
    }
  });

  it("clamps the setpoint to 17 and 22", async () => {
    expect((await target({ now: noon, open: true, wish: { mode: "comfort", setpoint: 12 } })).v).toBe(17);
    expect((await target({ now: noon, open: true, wish: { mode: "comfort", setpoint: 27 } })).v).toBe(22);
    expect((await target({ now: noon, open: true, wish: { mode: "comfort", setpoint: 19.5 } })).v).toBe(19.5);
  });
  it("clamps the setpoint under the cap minus its margin", async () => {
    expect((await target({ now: noon, open: true, wish: { mode: "comfort", setpoint: 22 }, params: { maxTemp: 21, hysteresis: 0.5 } })).v).toBe(20.5);
  });
  it("ignores a setpoint that is not a number", async () => {
    expect((await target({ now: noon, open: true, wish: { mode: "comfort", setpoint: "chaud" } })).v).toBe(20);
  });
  it("the temp >= maxTemp cut holds even when the hysteresis margin does not", async () => {
    // wish 22 clamped to 21.9; the room sits at 22.05 with the relay already closed:
    // below target + 0.2, so only the maxTemp cut can open it.
    const t = setup({ now: noon, open: true, temp: 22.05, heating: true, wish: { mode: "comfort", setpoint: 22 }, params: { maxTemp: 22, hysteresis: 0.1 } });
    await advance(60_000);
    expect(t.state.get("target")).toBe(21.9);
    expect(on(t.h1)).toBe(false);
    t.handle.stop();
  });
  it("never goes above the cap even when the room is hot", async () => {
    const t = setup({ now: noon, open: true, temp: 24.5, wish: { mode: "comfort", setpoint: 22 } });
    await advance(60_000);
    expect(on(t.h1)).toBe(false);
    t.handle.stop();
  });
});

describe("rule 3 — targets while the guest drives", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("holds comfort all night with no wish", async () => {
    const t = setup({ now: at(7, 1, 0), open: true, temp: 18 });
    await advance(60_000);
    expect(t.state.get("target")).toBe(20);
    expect(on(t.h1)).toBe(true);
    t.handle.stop();
  });
  it("holds the wished setpoint day and night", async () => {
    const t = setup({ now: at(7, 3, 0), open: true, temp: 18, wish: { mode: "comfort", setpoint: 21.5 } });
    await advance(60_000);
    expect(t.state.get("target")).toBe(21.5);
    t.handle.stop();
  });
  it("frost wish: frost temperature, relay off in a mild room", async () => {
    const t = setup({ now: at(7, 12, 0), open: true, temp: 19, wish: { mode: "frost" } });
    await advance(60_000);
    expect(t.state.get("target")).toBe(7);
    expect(t.state.get("summary")).toBe("Voyageur : hors gel");
    expect(on(t.h1)).toBe(false);
    expect(t.logs).toContain("Voyageur : hors gel");
    t.handle.stop();
  });
  it("does not plan a pre-heat while the guest drives", async () => {
    const t = setup({ now: at(7, 21, 0), open: true, temp: 15, wish: { mode: "comfort", setpoint: 20 } });
    await advance(3_600_000);
    expect(t.logs.some((l) => l.startsWith("Préchauffe :"))).toBe(false);
    t.handle.stop();
  });
  it("is not lowered by a room that nobody moves in", async () => {
    const t = setup({ now: at(7, 12, 0), open: true, temp: 19, params: { motionSensors: ["pir"] }, extra: [pir()] });
    await advance(3 * 3_600_000);
    expect(t.state.get("target")).toBe(20);
    expect(t.logs.some((l) => l.includes("sans mouvement"))).toBe(false);
    t.handle.stop();
  });
  it("still cuts on an open window", async () => {
    const win = contact();
    const t = setup({ now: at(7, 12, 0), open: true, temp: 15, wish: { mode: "comfort", setpoint: 22 }, params: { windowSensors: ["win"] }, extra: [win] });
    await advance(60_000);
    expect(on(t.h1)).toBe(true);
    win.dataBindings[0].value = false;
    await advance(3 * 60_000);
    expect(on(t.h1)).toBe(false);
    expect(t.state.get("summary")).toBe("Fenêtre ouverte — chauffage coupé");
    t.handle.stop();
  });
});

describe("rule 4 — departure", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("hands back to the plan and drops the opening", async () => {
    const t = setup({ now: at(9, 9, 50), open: true, temp: 18, wish: { mode: "comfort", setpoint: 21 } });
    await advance(60_000);
    expect(t.state.get("target")).toBe(21);
    await advance(15 * 60_000);
    expect(t.state.get("guestOpen") ?? null).toBeNull();
    expect(t.state.get("target")).toBe(7);
    expect(t.logs).toContain("Départ : fin du pilotage voyageur");
    t.handle.stop();
  });

  it("leaves the previous guest's wish inert for the next stay", async () => {
    const next = at(12, 16, 0);
    const t = setup({ now: at(12, 18, 0), open: true, arrival: next, departure: at(14, 10, 0), wish: { mode: "comfort", setpoint: 22, stay: ARRIVAL } });
    await advance(60_000);
    // Opened for the new stay, but the wish belongs to the previous one.
    expect(t.state.get("target")).toBe(20);
    expect(t.state.get("summary")).toBe("Voyageur : confort 20 °C");
    t.handle.stop();
  });
});

describe("rule 5 — status order", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("sends the status JSON, then only on change and at most once a minute", async () => {
    const t = setup({ now: at(7, 12, 0), open: true, temp: 18, wish: { mode: "comfort", setpoint: 21 } });
    await advance(5_000);
    expect(t.orders).toEqual([{ preheated: true, heating: true, target: 21, cut: null, ownerMode: "auto" }]);
    await advance(10 * 60_000);
    expect(t.orders.length).toBe(1);
    t.set(t.room, "temperature", 21.5);
    await advance(10 * 60_000);
    expect(t.orders.length).toBe(2);
    expect(t.orders[1]).toEqual({ preheated: true, heating: false, target: 21, cut: null, ownerMode: "auto" });
    t.set(t.room, "temperature", 21.4);
    t.set(t.room, "temperature", 21.5);
    await advance(10 * 60_000);
    expect(t.orders.length).toBe(2);
    t.handle.stop();
  });

  it("reports the window cut and the owner's mode, a minute apart", async () => {
    const win = contact();
    const t = setup({ now: at(7, 12, 0), open: true, temp: 18, params: { windowSensors: ["win"] }, extra: [win] });
    await advance(5_000);
    const before = t.orders.length;
    win.dataBindings[0].value = false;
    await advance(2 * 60_000);
    expect(t.orders.length).toBeGreaterThan(before);
    expect(t.orders.at(-1)).toMatchObject({ cut: "window", heating: false });
    t.handle.onAction!("set_mode", { mode: "off" });
    await advance(2 * 60_000);
    expect(t.orders.at(-1)).toMatchObject({ ownerMode: "off", cut: null });
    t.handle.stop();
  });

  it("says preheated: false while nothing opened it", async () => {
    const t = setup({ now: at(7, 12, 0), temp: 21 });
    await advance(5_000);
    expect(t.orders[0]).toMatchObject({ preheated: false, ownerMode: "auto", target: 20 });
    t.handle.stop();
  });
});
