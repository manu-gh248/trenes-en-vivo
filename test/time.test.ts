import { describe, expect, it } from "vitest";
import { hhmm, madridIsoToEpoch, madridToEpoch } from "../src/time";

describe("hora de Madrid", () => {
  it("invierno (UTC+1)", () => {
    expect(madridToEpoch("20261210", "18:21")).toBe(Date.UTC(2026, 11, 10, 17, 21) / 1000);
  });
  it("verano (UTC+2)", () => {
    expect(madridToEpoch("20270715", "08:00")).toBe(Date.UTC(2027, 6, 15, 6, 0) / 1000);
  });
  it("horas de más de 24 (trenes nocturnos)", () => {
    expect(madridToEpoch("20261210", "25:10")).toBe(Date.UTC(2026, 11, 11, 0, 10) / 1000);
  });
  it("día del cambio de hora (28-mar-2027)", () => {
    expect(madridToEpoch("20270328", "01:30")).toBe(Date.UTC(2027, 2, 28, 0, 30) / 1000);
    expect(madridToEpoch("20270328", "04:00")).toBe(Date.UTC(2027, 2, 28, 2, 0) / 1000);
  });
  it("ida y vuelta", () => {
    expect(hhmm(madridToEpoch("20261210", "07:05"))).toBe("07:05");
    expect(madridIsoToEpoch("2026-12-10T19:24:00")).toBe(madridToEpoch("20261210", "19:24"));
  });
});
