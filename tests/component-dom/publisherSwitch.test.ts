// @vitest-environment jsdom
// O2-5: en un teléfono el Publisher no se abre; la galería dice que está disponible en un ordenador.
import { afterEach, expect, it, vi } from "vitest";
import { publisherFitsScreen } from "../../src/features/publishing/publisherSwitch";

afterEach(() => vi.unstubAllGlobals());
const screen = (narrow: boolean) => vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(max-width: 760px)" && narrow }));

it("cabe en una pantalla ancha y no en la de un teléfono", () => {
  screen(false); expect(publisherFitsScreen()).toBe(true);
  screen(true); expect(publisherFitsScreen()).toBe(false);
});
