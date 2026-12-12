import { describe, expect, it } from "vitest";
import { containsNumber, extractNumbers, merchantMatches, normalizeMerchant } from "./scoring.ts";

describe("merchant matching", () => {
  it("ignores case, accents, punctuation and spacing", () => {
    expect(normalizeMerchant("Cafetería El-Grano de Oro")).toBe("cafeteriaelgranodeoro");
    expect(merchantMatches("Streamflix.com", "STREAMFLIX")).toBe(true);
    expect(merchantMatches("Restaurante El Fogon Criollo", "Restaurante El Fogón Criollo")).toBe(
      true,
    );
  });

  it("is strict about missing merchants", () => {
    expect(merchantMatches(null, null)).toBe(true);
    expect(merchantMatches(null, "Colmado")).toBe(false);
    expect(merchantMatches("Colmado", null)).toBe(false);
    expect(merchantMatches("Colmado Don Pepe", "Farmacia")).toBe(false);
  });
});

describe("number extraction", () => {
  it.each([
    ["Gastaron RD$3,535.00 en comida", 3535],
    ["Gastaron RD$3.535,00 en comida", 3535],
    ["Total: 24,678.05 DOP y 105.39 USD.", 24678.05],
    ["Total: 24,678.05 DOP y 105.39 USD.", 105.39],
    ["Pagaron 2 veces.", 2],
    ["US$15.99", 15.99],
  ])("finds the number in %j", (text, expected) => {
    expect(containsNumber(text, expected)).toBe(true);
  });

  it("does not invent matches", () => {
    expect(containsNumber("RD$3,535.00", 353.5)).toBe(false);
    expect(containsNumber("No hay transacciones", 0)).toBe(false);
  });

  it("strips trailing punctuation", () => {
    expect(extractNumbers("son 1500.")).toContain(1500);
  });
});
