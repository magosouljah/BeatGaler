import { describe, expect, it, vi } from "vitest";
import { cardTags } from "../../src/features/design/shared/beatCardTags";
describe("approved 150px BeatCard tags", () => {
  it("keeps very long tags reachable through the shared peek instead of overflowing the card", () => {
    vi.spyOn(HTMLCanvasElement.prototype,"getContext").mockReturnValue(null);
    const tags=["An exceptionally long musical description that cannot fit in one card"];
    const packed=cardTags(tags,{});
    expect(packed.names).toEqual([]); expect(packed.hidden).toEqual(tags); expect(packed.dots).toHaveLength(1);
  });
  it("deduplicates color dots and accounts for every hidden tag", () => {
    const tags=Array.from({length:20},(_,i)=>`Musical style number ${i}`);
    const colors=Object.fromEntries(tags.map((tag,i)=>[tag,i%2?"#ff0000":"#00ff00"]));
    const packed=cardTags(tags,colors);
    expect(new Set(packed.dots).size).toBe(packed.dots.length);
    expect(packed.dots.length).toBeGreaterThan(0);
    expect(new Set(packed.hidden.map(tag=>colors[tag]))).toEqual(new Set(packed.dots));
    expect(packed.names.length+packed.hidden.length).toBe(tags.length);
    expect([...packed.names,...packed.hidden].sort()).toEqual([...tags].sort());
  });
  it("sorts presentation alphabetically without mutating persisted tags", () => {
    const tags=["Trap","Ambient","Dark"]; const original=[...tags];
    const packed=cardTags(tags,{});
    expect([...packed.names,...packed.hidden]).toEqual(["Ambient","Dark","Trap"]); expect(tags).toEqual(original);
  });
});
