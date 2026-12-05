// The Publisher's presets live on the server. A fake server with the same rule as the real one (saving needs the
// version that was read) stands in for it; two stores are two devices of the same account.
import { describe, expect, it } from "vitest";
import { CatalogApiError } from "../../src/features/library/catalog/catalogHttp";
import { createPublisherPresetStore, type PublisherPresetsPort } from "../../src/features/publishing/publisherPresets";

type Stored = Awaited<ReturnType<PublisherPresetsPort["getPublisherPresets"]>>["presets"];
function fakeServer(initial: Stored = {}) {
  let presets = initial; let version = Object.keys(initial).length ? 1 : 0;
  const seen = { puts: [] as Array<{ presets: Stored; expectedVersion: string }> };
  let failure: Error | null = null;
  const port: PublisherPresetsPort = {
    getPublisherPresets: async () => ({ presets, version: String(version) }),
    async putPublisherPresets(next, expectedVersion) {
      seen.puts.push({ presets: next, expectedVersion });
      if (failure) throw failure;
      if (expectedVersion !== String(version)) throw new CatalogApiError(409, "VERSION_CONFLICT", "changed", { current_version: String(version) });
      presets = next; version++;
      return { presets, version: String(version) };
    },
  };
  return { port, seen, stored: () => presets, failWith: (error: Error | null) => { failure = error; } };
}
const preset = (name: string, title: string) => ({ title, description: "d", tags: "t", preset: name });

describe("presets del Publisher en el servidor", () => {
  it("carga lo guardado con el nombre de cada preset", async () => {
    const server = fakeServer({ Trap: { title: "a", description: "d", tags: "t" } });
    expect(await createPublisherPresetStore(server.port).load()).toEqual({ Trap: preset("Trap", "a") });
  });

  it("guarda solo título, descripción y etiquetas, con la versión que leyó", async () => {
    const server = fakeServer();
    const store = createPublisherPresetStore(server.port);
    await store.load();
    expect(await store.save({ Trap: preset("Trap", "a") })).toEqual({ Trap: preset("Trap", "a") });
    await store.save({ Trap: preset("Trap", "b") });
    expect(server.seen.puts).toEqual([
      { presets: { Trap: { title: "a", description: "d", tags: "t" } }, expectedVersion: "0" },
      { presets: { Trap: { title: "b", description: "d", tags: "t" } }, expectedVersion: "1" },
    ]);
  });

  it("dos dispositivos: lo que guarda uno no borra lo que guardó el otro", async () => {
    const server = fakeServer({ Viejo: { title: "v", description: "d", tags: "t" }, Comun: { title: "c", description: "d", tags: "t" } });
    const phone = createPublisherPresetStore(server.port), laptop = createPublisherPresetStore(server.port);
    const onPhone = await phone.load(); const onLaptop = await laptop.load();

    // El teléfono añade uno y cambia otro; el portátil, sin saberlo, borra «Viejo» y añade el suyo.
    await phone.save({ ...onPhone, Movil: preset("Movil", "m"), Comun: preset("Comun", "c2") });
    const { Viejo: _removed, ...rest } = onLaptop;
    const merged = await laptop.save({ ...rest, Portatil: preset("Portatil", "p") });

    expect(merged).toEqual({ Comun: preset("Comun", "c2"), Movil: preset("Movil", "m"), Portatil: preset("Portatil", "p") });
    expect(Object.keys(server.stored()).sort()).toEqual(["Comun", "Movil", "Portatil"]);
    // Tras resolverlo, el portátil sigue guardando sin conflicto.
    await laptop.save({ ...merged, Otro: preset("Otro", "o") });
    expect(Object.keys(server.stored())).toContain("Otro");
  });

  it("un fallo que no es conflicto llega a quien guarda y no se reintenta", async () => {
    const server = fakeServer();
    const store = createPublisherPresetStore(server.port);
    await store.load();
    server.failWith(new CatalogApiError(503, "CATALOG_UNAVAILABLE", "down"));
    await expect(store.save({ Trap: preset("Trap", "a") })).rejects.toThrow("down");
    expect(server.seen.puts).toHaveLength(1);
    server.failWith(null);
    expect(await store.save({ Trap: preset("Trap", "a") })).toEqual({ Trap: preset("Trap", "a") });
  });
});
