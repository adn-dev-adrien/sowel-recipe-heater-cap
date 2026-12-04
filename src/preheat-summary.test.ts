// Pre-heat start shown first in the summary (v1.3.0): a truncated tile line must still show it.
import { describe, it, expect } from "vitest";
import { preheatSummary, whenLabel } from "./occupancy.js";

const at = (d: number, h: number, m = 0): number => new Date(2026, 11, d, h, m).getTime();
const now = at(4, 8, 48);

describe("whenLabel", () => {
  it("gives the bare time today, « demain » tomorrow, the date later", () => {
    expect(whenLabel(at(4, 10, 15), now)).toBe("10:15");
    expect(whenLabel(at(5, 10, 15), now)).toBe("demain 10:15");
    expect(whenLabel(at(6, 10, 15), now)).toBe("06/12 10:15");
  });
});

describe("preheatSummary", () => {
  it("leads with the start and keeps the arrival time", () => {
    expect(preheatSummary(at(4, 10, 15), now, "Vide — arrivée 04/12 16:00", at(4, 16))).toBe("Préchauffe 10:15 · arrivée 16:00");
    expect(preheatSummary(at(5, 10, 15), now, "Vide — arrivée 05/12 16:00", at(5, 16))).toBe("Préchauffe demain 10:15 · arrivée 16:00");
    expect(preheatSummary(at(6, 10, 15), now, "Vide — arrivée 06/12 16:00", at(6, 16))).toBe("Préchauffe 06/12 10:15 · arrivée 16:00");
  });

  it("dates the arrival when the pre-heat starts the day before", () => {
    expect(preheatSummary(at(4, 23, 30), now, "Vide — arrivée 05/12 03:00", at(5, 3))).toBe("Préchauffe 23:30 · arrivée demain 03:00");
  });

  it("puts the current state after the start when no arrival is awaited", () => {
    expect(preheatSummary(at(5, 6, 15), at(4, 23, 0), "Séjour : nuit 18 °C", null)).toBe("Préchauffe demain 06:15 · séjour : nuit 18 °C");
  });
});
