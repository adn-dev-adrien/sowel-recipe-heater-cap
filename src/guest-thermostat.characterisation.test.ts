// Spec 005 — characterisation: without the optional `guestThermostat` slot the recipe behaves as 1.4.0.
// The trace below was recorded on 1.4.0 before the slot existed and must never change.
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

const heater = (id: string): Eq => ({
  id, name: id, type: "switch",
  dataBindings: [{ alias: "state", category: "light_state", value: "OFF" }],
  orderBindings: [{ alias: "state", category: "light_toggle", type: "boolean" }],
});
const sensor = (id: string, t: number): Eq => ({
  id, name: id, type: "sensor",
  dataBindings: [{ alias: "temperature", category: "temperature", value: t }],
  orderBindings: [],
});
const pir = (id: string): Eq => ({
  id, name: id, type: "sensor",
  dataBindings: [{ alias: "occupancy", category: "motion", value: false }],
  orderBindings: [],
});

const at = (d: number, h: number, m = 0): number => new Date(2026, 11, d, h, m).getTime();
const hhmm = (t: number): string => {
  const d = new Date(t);
  return `${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

describe("1.4.0 behaviour without the guest thermostat slot", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("replays a whole winter stay identically", async () => {
    vi.setSystemTime(at(6, 8, 0));
    const h1 = heater("h1");
    const room = sensor("room", 12);
    const motion = pir("pir");
    const stays: Eq = {
      id: "stays", name: "Séjours Gîte", type: "sensor",
      dataBindings: [
        { alias: "occupied", value: false },
        { alias: "arrival", value: new Date(at(6, 16, 0)).toISOString() },
        { alias: "departure", value: new Date(at(8, 10, 0)).toISOString() },
      ],
      orderBindings: [],
    };
    const byId = new Map([h1, room, motion, stays, sensor("out", 4)].map((e) => [e.id, e]));
    const state = new Map<string, unknown>();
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
      log: () => undefined,
      helpers: { parseDuration, formatDuration: (ms: number) => `${Math.round(ms / 60_000)}min` },
      dispatchOrder: async (id: string, alias: string, value: unknown) => {
        const b = byId.get(id)?.dataBindings.find((x) => x.alias === alias);
        if (b) b.value = value === true || value === "ON" ? "ON" : "OFF";
        return { success: true };
      },
    };
    state.set("model", { gain: 3.3, tau: 16, gainSamples: 5, tauSamples: 5 });
    const handle = createRecipe().createInstance(
      { zone: "z", heaters: ["h1"], sensor: "room", source: "stays", stays: "stays", motionSensors: ["pir"], comfortTemp: 20, nightTemp: 17, frostTemp: 7, maxTemp: 24, outdoorSensor: "out" },
      ctx as never,
    );
    const temp = { v: 12 };
    const trace: string[] = [];
    let last = "";
    while (Date.now() < at(8, 12, 0)) {
      const now = Date.now();
      const on = h1.dataBindings[0].value === "ON";
      temp.v += (3.3 * (on ? 1 : 0) - (temp.v - 4) / 16) / 60;
      room.dataBindings[0].value = Math.round(temp.v * 100) / 100;
      stays.dataBindings[0].value = now >= at(6, 16, 0) && now < at(8, 10, 0);
      // Somebody about in the evening of the arrival, then nobody.
      motion.dataBindings[0].value = now >= at(6, 16, 0) && now < at(6, 21, 0);
      const summary = String(state.get("summary")).replace(/Préchauffe (demain )?\d\d:\d\d/, "Préchauffe <heure>");
      const row = `${state.get("target")}|${state.get("status")}|${summary}|${on ? "on" : "off"}`;
      if (row !== last) trace.push(`${hhmm(now)} ${row}`);
      last = row;
      await vi.advanceTimersByTimeAsync(60_000);
    }
    handle.stop();
    await expect(trace.join("\n") + "\n").toMatchFileSnapshot("./__snapshots__/guest-thermostat.characterisation.txt");
  });
});
