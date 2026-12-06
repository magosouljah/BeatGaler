// P-7: los permisos de publicación que da el servidor (límites del plan y beats ya publicados), con dobles.
import { describe, expect, it, vi } from "vitest";
import { createPublishPermits, limitMessage } from "../../src/features/publishing/publishPermits";
import { rememberedChannel } from "../../src/features/publishing/rememberedChannel";
import { CatalogApiError } from "../../src/features/library/catalog/catalogHttp";

const answer = { published: { a: "2026-12-03T12:00:00.000Z" }, used: { day: 1, month: 1 }, limits: { day: 30, month: 300 } };
const port = (grant = vi.fn(async (_beatIds: string[]) => answer)) => ({ getPublishPermits: vi.fn(async () => answer), grantPublishPermits: grant });

describe("permisos de publicación", () => {
  it("pide un permiso por beat una sola vez: reintentar uno que ya lo tiene no gasta otro", async () => {
    const source = port();
    const permits = createPublishPermits(source);
    expect(await permits.published()).toEqual(answer.published);
    expect(await permits.request(["a", "b"])).toBeNull();
    expect(await permits.request(["a", "b", "c"])).toBeNull();
    expect(await permits.request(["a"])).toBeNull();
    expect(source.grantPublishPermits.mock.calls).toEqual([[["a", "b"]], [["c"]]]);
  });
  it("si el plan no da más lo dice con el límite y desde cuándo se puede, y no da ningún permiso por concedido", async () => {
    const refuse = vi.fn(async (_beatIds: string[]) => { throw new CatalogApiError(409, "PUBLISH_LIMIT", "limit", { window: "day", limit: 30, used: 29, requested: 2, retry_at: "2026-12-11T09:30:00.000Z" }); });
    const permits = createPublishPermits(port(refuse));
    const message = await permits.request(["a", "b"]);
    expect(message).toMatch(/^Your plan allows 30 videos a day\. You can publish these 2 beats after /);
    await permits.request(["a", "b"]);
    expect(refuse).toHaveBeenCalledTimes(2);
  });
  it("explica el límite de 30 días y el caso de pedir más de lo que el plan da de una vez", () => {
    expect(limitMessage({ window: "month", limit: 300, retry_at: "no es fecha" }, 1)).toBe("Your plan allows 300 videos every 30 days.");
    expect(limitMessage({ window: "day", limit: 30 }, 45)).toBe("Your plan allows 30 videos a day. Publish 30 or fewer at a time.");
  });
  it("otro fallo del servidor no se confunde con el límite", async () => {
    const permits = createPublishPermits(port(vi.fn(async () => { throw new Error("sin red"); })));
    await expect(permits.request(["a"])).rejects.toThrow("sin red");
  });
});

describe("canal recordado", () => {
  it("guarda nombre e imagen por cuenta, nunca el permiso de Google, y se puede olvidar", () => {
    const mine = rememberedChannel("cuenta-1");
    expect(mine.load()).toBeNull();
    mine.save({ id: "UC1", name: "Canal", avatarUrl: null, token: "secreto" } as never);
    expect(mine.load()).toEqual({ id: "UC1", name: "Canal", avatarUrl: null });
    expect(rememberedChannel("cuenta-2").load()).toBeNull();
    mine.save(null);
    expect(mine.load()).toBeNull();
  });
  it("un dato guardado que no es un canal se ignora", () => {
    window.localStorage.setItem("beatgaler:publisher-channel:cuenta-3", "{roto");
    expect(rememberedChannel("cuenta-3").load()).toBeNull();
  });
});
