import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { isFresh, linearTriggers, verifyLinearSignature } from "./linear.js";

const explore = { id: "l-explore", name: "agent:explore" };
const implement = { id: "l-implement", name: "agent:implement" };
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

describe("linearTriggers", () => {
  it("startet Explore oder Implement, wenn das Label beim Update dazukommt", () => {
    const exploreEvent = { type: "Issue", action: "update", data: issue([bug, explore]), updatedFrom: { labelIds: ["l-bug"] } };
    expect(linearTriggers(exploreEvent)).toEqual([{ kind: "explore", ticket: "WEI-45" }]);

    const implEvent = { type: "Issue", action: "update", data: issue([bug, implement]), updatedFrom: { labelIds: ["l-bug", "l-explore"] } };
    expect(linearTriggers(implEvent)).toEqual([{ kind: "implement", ticket: "WEI-45" }]);
  });

  it("startet bei einem neuen Ticket mit dem Label", () => {
    expect(linearTriggers({ type: "Issue", action: "create", data: issue([explore]) })).toEqual([{ kind: "explore", ticket: "WEI-45" }]);
    expect(linearTriggers({ type: "Issue", action: "create", data: issue([implement]) })).toEqual([{ kind: "implement", ticket: "WEI-45" }]);
  });

  it("ignoriert Updates, bei denen das Label schon dran war", () => {
    const event = { type: "Issue", action: "update", data: issue([explore, implement]), updatedFrom: { labelIds: ["l-explore", "l-implement"] } };
    expect(linearTriggers(event)).toEqual([]);
  });

  it("ignoriert Updates ohne Label-Änderung", () => {
    const event = { type: "Issue", action: "update", data: issue([explore]), updatedFrom: { title: "alt" } };
    expect(linearTriggers(event)).toEqual([]);
  });

  it("ignoriert Tickets ohne das Label, andere Typen und remove", () => {
    expect(linearTriggers({ type: "Issue", action: "create", data: issue([bug]) })).toEqual([]);
    expect(linearTriggers({ type: "Comment", action: "create", data: issue([explore]) })).toEqual([]);
    expect(linearTriggers({ type: "Issue", action: "remove", data: issue([implement]) })).toEqual([]);
  });
});
