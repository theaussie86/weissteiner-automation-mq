import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { exploreTicket, isFresh, verifyLinearSignature } from "./linear.js";

const explore = { id: "l-explore", name: "agent:explore" };
const bug = { id: "l-bug", name: "Bug" };
const issue = (labels: object[]) => ({ identifier: "WEI-45", labels });

describe("verifyLinearSignature", () => {
  const raw = Buffer.from('{"type":"Issue"}');
  const sign = (secret: string) => createHmac("sha256", secret).update(raw).digest("hex");

  it("akzeptiert die richtige Signatur", () => {
    expect(verifyLinearSignature(raw, sign("geheim"), "geheim")).toBe(true);
  });

  it("lehnt falsche, fehlende und kaputte Signaturen ab", () => {
    expect(verifyLinearSignature(raw, sign("anders"), "geheim")).toBe(false);
    expect(verifyLinearSignature(raw, undefined, "geheim")).toBe(false);
    expect(verifyLinearSignature(raw, "abc", "geheim")).toBe(false);
  });
});

describe("isFresh", () => {
  it("lässt nur Zustellungen innerhalb einer Minute durch", () => {
    expect(isFresh(1_000_000, 1_030_000)).toBe(true);
    expect(isFresh(1_000_000, 1_061_000)).toBe(false);
    expect(isFresh(undefined, 1_000_000)).toBe(false);
  });
});

describe("exploreTicket", () => {
  it("startet, wenn das Label beim Update dazukommt", () => {
    const event = { type: "Issue", action: "update", data: issue([bug, explore]), updatedFrom: { labelIds: ["l-bug"] } };
    expect(exploreTicket(event)).toBe("WEI-45");
  });

  it("startet bei einem neuen Ticket mit dem Label", () => {
    expect(exploreTicket({ type: "Issue", action: "create", data: issue([explore]) })).toBe("WEI-45");
  });

  it("ignoriert Updates, bei denen das Label schon dran war", () => {
    const event = { type: "Issue", action: "update", data: issue([explore]), updatedFrom: { labelIds: ["l-explore"] } };
    expect(exploreTicket(event)).toBeNull();
  });

  it("ignoriert Updates ohne Label-Änderung", () => {
    const event = { type: "Issue", action: "update", data: issue([explore]), updatedFrom: { title: "alt" } };
    expect(exploreTicket(event)).toBeNull();
  });

  it("ignoriert Tickets ohne das Label, andere Typen und remove", () => {
    expect(exploreTicket({ type: "Issue", action: "create", data: issue([bug]) })).toBeNull();
    expect(exploreTicket({ type: "Comment", action: "create", data: issue([explore]) })).toBeNull();
    expect(exploreTicket({ type: "Issue", action: "remove", data: issue([explore]) })).toBeNull();
  });
});
