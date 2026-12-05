import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRecipe } from "./index.js";

// ============================================================
// Spec 004: heater with no effect (rule A) and slow open window (rule B)
// ============================================================

interface Binding {
  alias: string;
  category?: string;
  value?: unknown;
  lastUpdated?: string | null;
}
interface Eq {
  id: string;
  name: string;
  type: string;
  dataBindings: Binding[];
  orderBindings: Array<{ alias: string; category?: string; type?: string }>;
}

function parseDuration(value: unknown): number {
  if (typeof value === "number") return value;
  const m = String(value).match(/^(\d+)\s*(s|m|h)$/);
  if (!m) throw new Error(`Invalid duration: ${String(value)}`);
  const n = Number(m[1]);
  return m[2] === "s" ? n * 1000 : m[2] === "m" ? n * 60_000 : n * 3_600_000;
}
const formatDuration = (ms: number): string => `${Math.round(ms / 60_000)}min`;

const heater = (id: string): Eq => ({
  id,
  name: id,
  type: "switch",
  dataBindings: [{ alias: "state", category: "light_state", value: "OFF" }],
  orderBindings: [{ alias: "state", category: "light_toggle", type: "boolean" }],
});
const sensor = (id: string, t: number): Eq => ({
  id,
  name: id,
  type: "sensor",
  dataBindings: [{ alias: "temperature", category: "temperature", value: t }],
  orderBindings: [],
});

interface Alarm {
  type: string;
  alarmId: string;
  level?: string;
  source: string;
  message: string;
  zoneId: string | null;
}

function makeCtx(equipments: Eq[], opts: { emit?: boolean; openWindows?: () => number } = {}) {
  const byId = new Map(equipments.map((e) => [e.id, e]));
  const logs: Array<{ message: string; level?: string }> = [];
  const alarms: Alarm[] = [];
  const state = new Map<string, unknown>();
  const eventBus: Record<string, unknown> = { onType: () => () => undefined };
  if (opts.emit !== false) eventBus.emit = (e: Alarm) => void alarms.push(e);
  const ctx = {
    eventBus,
    equipmentManager: {
      getById: (id: string) => byId.get(id) ?? null,
      getByIdWithDetails: (id: string) => byId.get(id) ?? null,
    },
    zoneManager: { getById: (id: string) => ({ id, name: "Chambre Nord" }) },
    zoneAggregator: opts.openWindows
      ? { getByZoneId: () => ({ openWindows: opts.openWindows!() }) }
      : undefined,
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    state: {
      get: (k: string) => state.get(k) ?? null,
      set: (k: string, v: unknown) => void state.set(k, v),
      delete: (k: string) => void state.delete(k),
      clear: () => state.clear(),
    },
    log: (message: string, level?: string) => void logs.push({ message, level }),
    helpers: { parseDuration, formatDuration },
    dispatchOrder: async (id: string, alias: string, value: unknown) => {
      const b = byId.get(id)?.dataBindings.find((x) => x.alias === alias);
      if (b) b.value = value === true || value === "ON" ? "ON" : "OFF";
      return { success: true };
    },
  };
  return { ctx, logs, alarms, state };
}

const on = (e: Eq): boolean => e.dataBindings[0].value === "ON";
/** Monday 5 Oct 2026, local time. */
const at = (h: number, m = 0): number => new Date(2026, 9, 5, h, m).getTime();
const MIN = 60_000;

/** Day/night, comfort 20 °C: at 10:00 the target is 20. */
const PARAMS = {
  zone: "z",
  heaters: ["h1"],
  sensor: "room",
  source: "daynight",
  comfortTemp: 20,
  nightTemp: 17,
  outdoorSensor: "out",
};

function scene(params: Record<string, unknown> = {}, startTemp = 15, opts: Parameters<typeof makeCtx>[1] = {}) {
  vi.setSystemTime(at(10, 0));
  const h1 = heater("h1");
  const room = sensor("room", startTemp);
  const c = makeCtx([h1, room, sensor("out", 5)], opts);
  const setTemp = (v: number) => {
    room.dataBindings[0].value = v;
  };
  const start = (existing?: typeof c) => createRecipe().createInstance({ ...PARAMS, ...params }, (existing ?? c).ctx as never);
  /** Advance `minutes`, one minute at a time, setting the room reading from `f(minutesSinceCall)`. */
  const run = async (minutes: number, f?: (min: number) => number) => {
    for (let i = 1; i <= minutes; i++) {
      if (f) setTemp(f(i));
      await vi.advanceTimersByTimeAsync(MIN);
    }
  };
  return { ...c, h1, room, setTemp, start, run };
}

const raised = (alarms: Alarm[]) => alarms.filter((a) => a.type === "system.alarm.raised");
const resolved = (alarms: Alarm[]) => alarms.filter((a) => a.type === "system.alarm.resolved");

describe("rule A: heater with no effect", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("raises after exactly faultAfter on a dead radiator, with the alarm payload", async () => {
    const s = scene();
    const handle = s.start();
    await s.run(119);
    expect(on(s.h1)).toBe(true);
    expect(raised(s.alarms)).toHaveLength(0);
    expect(s.state.get("status")).toBe("heating");
    await s.run(2);
    expect(raised(s.alarms)).toHaveLength(1);
    expect(raised(s.alarms)[0]).toEqual({
      type: "system.alarm.raised",
      alarmId: "heater-cap:fault:z:room",
      level: "warning",
      source: "Chambre Nord",
      message: "Radiateur sans effet : chauffe depuis 2 h, 15,0 → 15,0 °C — radiateur arrêté, thermostat trop bas ou fenêtre ouverte ?",
      zoneId: "z",
    });
    const log = s.logs.find((l) => l.message.startsWith("Radiateur sans effet"));
    expect(log?.level).toBe("warn");
    expect(log?.message).toBe(raised(s.alarms)[0].message);
    expect(s.state.get("status")).toBe("fault");
    expect(String(s.state.get("summary"))).toMatch(/^Radiateur sans effet — /);
    // The recipe keeps heating during the alert.
    expect(on(s.h1)).toBe(true);
    handle.stop();
  });

  it("works in the stays mode as well as day/night", async () => {
    const stays: Eq = {
      id: "stays",
      name: "Séjours",
      type: "sensor",
      dataBindings: [
        { alias: "occupied", value: true },
        { alias: "arrival", value: "" },
        { alias: "departure", value: "" },
      ],
      orderBindings: [],
    };
    vi.setSystemTime(at(10, 0));
    const h1 = heater("h1");
    const room = sensor("room", 15);
    const c = makeCtx([h1, room, sensor("out", 5), stays]);
    const handle = createRecipe().createInstance({ ...PARAMS, source: "stays", stays: "stays" }, c.ctx as never);
    for (let i = 0; i < 125; i++) await vi.advanceTimersByTimeAsync(MIN);
    expect(raised(c.alarms)).toHaveLength(1);
    handle.stop();
  });

  it("does not raise within 0.5 °C of the target", async () => {
    const s = scene({}, 19.6);
    const handle = s.start();
    await s.run(200);
    expect(on(s.h1)).toBe(true);
    expect(raised(s.alarms)).toHaveLength(0);
    handle.stop();
  });

  it("does not raise when the room gains enough", async () => {
    const s = scene();
    const handle = s.start();
    await s.run(240, (m) => 15 + m * 0.01); // 0.6 °C/h
    expect(raised(s.alarms)).toHaveLength(0);
    handle.stop();
  });

  it("raises on a radiator thermostat plateau under the target", async () => {
    const s = scene();
    const handle = s.start();
    await s.run(150, (m) => 15 + Math.min(m, 60) / 30); // 15 → 17 in 1 h, then stalls
    expect(raised(s.alarms)).toHaveLength(0);
    await s.run(40, () => 17);
    expect(raised(s.alarms)).toHaveLength(1);
    handle.stop();
  });

  it("does not count relays left on before the recipe wants heat (hand-back, then the day starts)", async () => {
    // 22:30, night target 17 °C, room at 16.9: no heat wanted. The relay was
    // left on by a hand-back and ignores every order. The pre-heat for 07:00
    // (at most 6 h ahead) later makes the recipe want heat; the radiator is dead.
    // The alert must wait faultAfter of *wanted* heating, never compare with
    // a reading taken while the relay was merely on.
    vi.setSystemTime(at(22, 30));
    const h1 = heater("h1");
    h1.dataBindings[0].value = "ON";
    const room = sensor("room", 16.9);
    const c = makeCtx([h1, room, sensor("out", 5)]);
    c.ctx.dispatchOrder = async () => ({ success: true }); // the relay stays where it is
    const handle = createRecipe().createInstance({ ...PARAMS, nightStart: "22:00", nightEnd: "07:00" }, c.ctx as never);
    let wantedFrom: number | null = null;
    let raisedAt: number | null = null;
    for (let i = 0; i < 11 * 60; i++) {
      await vi.advanceTimersByTimeAsync(MIN);
      if (wantedFrom === null && c.state.get("status") === "heating") wantedFrom = Date.now();
      if (raisedAt === null && raised(c.alarms).length > 0) raisedAt = Date.now();
    }
    expect(wantedFrom).not.toBeNull();
    expect(wantedFrom! - at(22, 30)).toBeGreaterThan(2 * 60 * MIN); // the relay was on long before
    expect(raisedAt).not.toBeNull();
    expect(raisedAt! - wantedFrom!).toBeGreaterThanOrEqual(120 * MIN);
    handle.stop();
  });

  it("does not join heating on both sides of a frost spell into one run", async () => {
    // 10:00 heat wanted at 17 °C; 10:30 frost; 11:30 back to auto with a
    // working radiator. Counting 10:00 → 12:00 as one run would compare 17.0
    // with 16.9 and raise a false alert.
    const s = scene({}, 17);
    const handle = s.start();
    await s.run(30, () => 17);
    handle.onAction?.("set_mode", { mode: "frost" });
    await s.run(60, (m) => 17 - m * 0.0084); // cools to 16.5
    handle.onAction?.("set_mode", { mode: "auto" });
    await s.run(150, (m) => 16.5 + m * 0.0135); // +0.8 °C/h
    expect(raised(s.alarms)).toHaveLength(0);
    handle.stop();
  });

  it("does not watch in forced comfort, where the window heuristic is off", async () => {
    const s = scene({}, 15);
    const handle = s.start();
    handle.onAction?.("set_mode", { mode: "comfort" });
    await s.run(300);
    expect(raised(s.alarms)).toHaveLength(0);
    handle.stop();
  });

  it("does not count a window cut, whatever the relays say", async () => {
    let open = 0;
    const s = scene({}, 15, { openWindows: () => open });
    s.h1.dataBindings[0].value = "ON";
    s.ctx.dispatchOrder = async () => ({ success: true });
    open = 1;
    const handle = s.start();
    await s.run(240);
    expect(raised(s.alarms)).toHaveLength(0);
    handle.stop();
  });

  it("restarts its window when the heating is interrupted", async () => {
    let open = 0;
    const s = scene({}, 15, { openWindows: () => open });
    const handle = s.start();
    await s.run(100);
    open = 1;
    await s.run(5); // contact held > 1 min: cut
    expect(on(s.h1)).toBe(false);
    open = 0;
    await s.run(100); // 100 min of heating again, not 205
    expect(raised(s.alarms)).toHaveLength(0);
    await s.run(25);
    expect(raised(s.alarms)).toHaveLength(1);
    handle.stop();
  });

  it("never raises on a mute sensor", async () => {
    const s = scene();
    s.room.dataBindings[0].lastUpdated = "2020-01-01 00:00:00";
    const handle = s.start();
    await s.run(240);
    expect(on(s.h1)).toBe(true); // fail-open: relays handed back
    expect(raised(s.alarms)).toHaveLength(0);
    handle.stop();
  });

  it("never raises in the cap mode", async () => {
    const s = scene({ source: "cap", maxTemp: 24 });
    const handle = s.start();
    await s.run(300);
    expect(raised(s.alarms)).toHaveLength(0);
    handle.stop();
  });

  it("is disabled by faultAfter 0", async () => {
    const s = scene({ faultAfter: 0 });
    const handle = s.start();
    await s.run(300);
    expect(raised(s.alarms)).toHaveLength(0);
    handle.stop();
  });

  it("is not raised twice, and resolves only near the target", async () => {
    const s = scene();
    const handle = s.start();
    await s.run(125);
    expect(raised(s.alarms)).toHaveLength(1);
    await s.run(240); // still dead: no second alert
    expect(raised(s.alarms)).toHaveLength(1);
    // The sun lifts the room 0.6 °C: not a resolution.
    await s.run(10, () => 15.6);
    expect(resolved(s.alarms)).toHaveLength(0);
    expect(s.state.get("status")).toBe("fault");
    // Under target - 0.3 (19.7): still not.
    await s.run(5, () => 19.6);
    expect(resolved(s.alarms)).toHaveLength(0);
    await s.run(3, () => 19.8);
    expect(resolved(s.alarms)).toHaveLength(1);
    expect(resolved(s.alarms)[0]).toEqual({
      type: "system.alarm.resolved",
      alarmId: "heater-cap:fault:z:room",
      source: "Chambre Nord",
      message: "Consigne atteinte (19,8 °C)",
      zoneId: "z",
    });
    expect(s.logs.some((l) => l.message === "Radiateur de nouveau efficace : 19,8 °C atteints")).toBe(true);
    expect(s.state.get("status")).not.toBe("fault");
    expect(String(s.state.get("summary"))).not.toMatch(/sans effet/);
    handle.stop();
  });

  it("survives a restart without being forgotten or emitted again", async () => {
    const s = scene();
    const first = s.start();
    await s.run(125);
    expect(raised(s.alarms)).toHaveLength(1);
    first.stop();
    expect(resolved(s.alarms)).toHaveLength(0); // stop does not resolve it
    const second = s.start();
    await s.run(240);
    expect(raised(s.alarms)).toHaveLength(1);
    expect(s.state.get("status")).toBe("fault");
    await s.run(3, () => 19.9);
    expect(resolved(s.alarms)).toHaveLength(1);
    second.stop();
  });

  it("still logs when the core offers no emit", async () => {
    const s = scene({}, 15, { emit: false });
    const handle = s.start();
    await s.run(125);
    expect(s.logs.some((l) => l.level === "warn" && l.message.startsWith("Radiateur sans effet"))).toBe(true);
    handle.stop();
  });
});

describe("rule B: slow open window", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const slowFall = (from: number) => (m: number) => from - m * 0.02; // 1.2 °C/h, 0.2 °C per 10 min

  it("cuts a slow drop while heating, then hands back when the room rises", async () => {
    const s = scene({ faultAfter: 0, comfortTemp: 22 }, 21);
    const handle = s.start();
    await s.run(40, slowFall(21));
    expect(on(s.h1)).toBe(true);
    await s.run(20, (m) => 21 - (m + 40) * 0.02);
    const cut = s.logs.find((l) => l.message.startsWith("Chute lente de"));
    expect(cut?.message).toMatch(/^Chute lente de 1,[01] °C en 1 h — fenêtre probablement entrouverte, chauffage coupé$/);
    expect(on(s.h1)).toBe(false);
    await s.run(3, () => 20.2); // the window was closed: +0.3 from the lowest point
    expect(s.logs.some((l) => l.message.startsWith("Fenêtre : la température repart"))).toBe(true);
    expect(on(s.h1)).toBe(true);
    handle.stop();
  });

  it("resets the no-effect window", async () => {
    const s = scene({ comfortTemp: 22 }, 21);
    const handle = s.start();
    await s.run(70, slowFall(21)); // cut at about 50-60 min
    expect(s.logs.some((l) => l.message.startsWith("Chute lente"))).toBe(true);
    await s.run(100, () => 19.8); // 2 h since the start, but the window was cut
    expect(raised(s.alarms)).toHaveLength(0);
    handle.stop();
  });

  it("never cuts in the cap mode, where the guest's remote decides", async () => {
    const s = scene({ source: "cap", maxTemp: 24, faultAfter: 0 }, 23);
    s.h1.dataBindings[0].value = "ON";
    const handle = s.start();
    await s.run(80, (m) => 23 - m * 0.02); // 1.2 °C/h, the towel radiator switched off
    expect(s.logs.some((l) => l.message.startsWith("Chute lente"))).toBe(false);
    expect(on(s.h1)).toBe(true);
    handle.stop();
  });

  it("does not cut while the recipe holds the heat off", async () => {
    const s = scene({ faultAfter: 0 }, 22); // target 20: no heat wanted
    const handle = s.start();
    await s.run(70, slowFall(22));
    expect(s.logs.some((l) => l.message.startsWith("Chute"))).toBe(false);
    expect(on(s.h1)).toBe(false);
    handle.stop();
  });

  it("is disabled by slowDropDelta 0", async () => {
    const s = scene({ faultAfter: 0, comfortTemp: 22, slowDropDelta: 0 }, 21);
    const handle = s.start();
    await s.run(75, slowFall(21));
    expect(s.logs.some((l) => l.message.startsWith("Chute"))).toBe(false);
    expect(on(s.h1)).toBe(true);
    handle.stop();
  });

  it("leaves the fast detector as it was", async () => {
    const s = scene({ faultAfter: 0, comfortTemp: 22 }, 21);
    const handle = s.start();
    await s.run(16, () => 21); // the first tick's re-arm period passes
    await s.run(12, (m) => 21 - m * 0.08); // 0.96 °C in 12 min
    const cut = s.logs.find((l) => l.message.startsWith("Chute de"));
    expect(cut?.message).toMatch(/^Chute de \d\.\d °C en moins de 10min — fenêtre probablement ouverte, chauffage coupé$/);
    expect(on(s.h1)).toBe(false);
    handle.stop();
  });

  it("does not fire on a few fresh samples after a re-arm", async () => {
    const s = scene({ faultAfter: 0, comfortTemp: 22 }, 21);
    const handle = s.start();
    // A sudden 1.1 °C step is the fast detector's job, but with its delta
    // raised the slow one must still wait for samples that span its window.
    await s.run(5, () => 21);
    await s.run(5, () => 19.9);
    expect(s.logs.some((l) => l.message.startsWith("Chute lente"))).toBe(false);
    handle.stop();
  });
});

describe("validate (spec 004 slots)", () => {
  const eqs = [heater("h1"), sensor("room", 18)];
  const v = (params: Record<string, unknown>) => () =>
    createRecipe().validate({ ...PARAMS, ...params }, makeCtx(eqs).ctx as never);

  it("accepts the defaults and the off switches", () => {
    expect(v({})).not.toThrow();
    expect(v({ faultAfter: 0, slowDropDelta: 0 })).not.toThrow();
    expect(v({ faultAfter: "0" })).not.toThrow();
  });
  it("refuses faultAfter under 30 minutes", () => expect(v({ faultAfter: "20m" })).toThrow(/30 minutes/));
  it("refuses faultRise outside 0.1-2", () => {
    expect(v({ faultRise: 0.05 })).toThrow(/gain/);
    expect(v({ faultRise: 2.5 })).toThrow(/gain/);
  });
  it("refuses a slow drop under the fast one", () => {
    expect(v({ slowDropDelta: 0.5 })).toThrow(/slow drop/);
    expect(v({ slowDropDelta: 0.6 })).not.toThrow();
  });
  it("still starts an older instance whose fast settings clash with the slow defaults", () => {
    expect(v({ dropDelta: 1.5 })).not.toThrow();
    expect(v({ dropWindow: "60m" })).not.toThrow();
  });
  it("only checks the slow pair where the drop heuristic runs", () => {
    expect(v({ dropDetection: false, slowDropDelta: 0.3 })).not.toThrow();
    expect(v({ windowSensors: ["w1"], slowDropDelta: 0.3 })).not.toThrow();
    expect(v({ dropDelta: 1.5, slowDropDelta: 1 })).toThrow(/slow drop/);
  });
  it("refuses a slow window not longer than the fast one", () =>
    expect(v({ slowDropWindow: "10m" })).toThrow(/window must be longer/));
  it("does not check the slow pair when the slow drop is off", () =>
    expect(v({ slowDropDelta: 0, slowDropWindow: "5m" })).not.toThrow());
});
