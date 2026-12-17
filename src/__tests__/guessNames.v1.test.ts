// BF_SERVER_GUESS_NAMES_v1 - names guessed from an email address read like names.
import { describe, expect, it } from "vitest";
import { nameFromAddress, prettyCompany, isGuessedName, looksLikePersonName } from "../lib/guessNames.js";

describe("guessed names", () => {
  it("splits run-together company names", () => {
    expect(prettyCompany("armadafinancial")).toBe("Armada Financial");
    expect(prettyCompany("firstusfinance")).toBe("First US Finance");
    expect(prettyCompany("lendingvalley")).toBe("Lending Valley");
    expect(prettyCompany("albertacf")).toBe("Alberta CF");
    expect(prettyCompany("signnow")).toBe("Signnow");
    expect(prettyCompany("acme-steel")).toBe("Acme Steel");
  });
  it("reads initial + surname addresses", () => {
    expect(nameFromAddress("ddoyle@x.com")).toBe("D Doyle");
    expect(nameFromAddress("pmazzei@x.com")).toBe("P Mazzei");
    expect(nameFromAddress("btsiobanos@x.com")).toBe("B Tsiobanos");
    expect(nameFromAddress("chad@x.com")).toBe("Chad");
    expect(nameFromAddress("craig@x.com")).toBe("Craig");
    expect(nameFromAddress("lester@x.com")).toBe("Lester");
    expect(nameFromAddress("jane.doe2@x.com")).toBe("Jane Doe");
  });
  it("knows a guessed name from a real one", () => {
    expect(isGuessedName("Ddoyle", "ddoyle@x.com")).toBe(true);
    expect(isGuessedName("D Doyle", "ddoyle@x.com")).toBe(true);
    expect(isGuessedName("Dan Doyle", "ddoyle@x.com")).toBe(false);
    expect(looksLikePersonName("Dan Doyle")).toBe(true);
    expect(looksLikePersonName("Support Team")).toBe(false);
    expect(looksLikePersonName("ddoyle@x.com")).toBe(false);
  });
});
