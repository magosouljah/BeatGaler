// @vitest-environment jsdom
// O2-1/O2-2: la galería de invitado enseña un beat de la caja local, edita sobre él, guarda el segundo sin enseñarlo
// y pide la cuenta, y no hace ninguna petición de red.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import GuestGallery from "../../src/features/guest/GuestGallery";
import { createGuestBeatBox, type GuestBeatBox, type GuestBeatMeta } from "../../src/features/guest/guestBeatBox";

const tracked = vi.hoisted(() => [] as string[]);
vi.mock("../../src/features/analytics/analytics", () => ({ track: (event: string) => { tracked.push(event); } }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const meta = (name: string): GuestBeatMeta => ({ name, bpm: "98", key: "Dm", tags: ["trap"], rating: 4, color: "#111111", color2: "#222222", image_base64: "" });
const audio = () => new Blob(["audio"], { type: "audio/mpeg" });

let root: Root; let host: HTMLElement; let fetcher: ReturnType<typeof vi.fn>; let box: GuestBeatBox;
const open = async () => { await act(async () => { root.render(<GuestGallery box={box} />); await new Promise((resolve) => setTimeout(resolve, 0)); }); };
const button = (text: string) => [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === text);
const click = async (el: Element | null | undefined) => { if (!el) throw new Error("no está"); await act(async () => { (el as HTMLElement).click(); await new Promise((resolve) => setTimeout(resolve, 0)); }); };

beforeEach(() => {
  tracked.length = 0;
  fetcher = vi.fn(async () => { throw new Error("la galería de invitado no usa la red"); });
  vi.stubGlobal("fetch", fetcher);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } });
  let n = 0; URL.createObjectURL = () => `blob:local-${++n}`; URL.revokeObjectURL = () => {};
  box = createGuestBeatBox({ idb: null });
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

describe("galería de invitado", () => {
  it("vacía, invita a añadir el primer beat", async () => {
    await open();
    expect(host.querySelector(".lab-empty")?.textContent).toContain("Empty Gallery");
    expect(host.querySelectorAll("[data-card]")).toHaveLength(0);
    expect(button("Add beat")).toBeDefined();
    expect(fetcher).not.toHaveBeenCalled();
    expect(tracked).toEqual(["guest_gallery_opened"]);
  });
  it("enseña el beat de la caja con sus datos y lo reproduce desde el archivo local", async () => {
    await box.add({ file: audio(), fileName: "vanta.mp3", meta: meta("Vanta") });
    await open();
    const card = host.querySelector("[data-card]")!;
    expect(card.textContent).toContain("Vanta");
    expect(card.textContent).toContain("98");
    expect(host.querySelector('[aria-label="Play Vanta"]')).not.toBeNull();
    expect(host.querySelector(".lab-empty")).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("con un beat deja añadir el segundo; el segundo espera sin verse y se pide crear la cuenta, con registro e inicio de sesión", async () => {
    await box.add({ file: audio(), fileName: "a.mp3", meta: meta("A") });
    await open();
    await click(button("+ Add beat"));
    expect(host.ownerDocument.body.textContent).toContain("Choose MP3 or WAV");
    expect(host.querySelector('[role="dialog"][aria-label="Create your account"]')).toBeNull();

    await act(async () => root.unmount()); root = createRoot(host);
    await box.add({ file: audio(), fileName: "b.mp3", meta: meta("B") });
    await open();
    // Solo el primero está a la vista; el segundo sigue guardado.
    expect([...host.querySelectorAll("[data-card]")].map((card) => card.getAttribute("data-card"))).toHaveLength(1);
    expect(host.querySelector("[data-card]")!.textContent).toContain("A");
    expect(await box.list()).toHaveLength(2);
    await click(button("+ Add beat"));
    const ask = host.querySelector('[role="dialog"][aria-label="Create your account"]')!;
    expect(ask.textContent).toContain("Create your account to add B");
    expect([...ask.querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href")])).toEqual([["Log in", "/gallery"], ["Sign up", "/signup"]]);
    expect(tracked).toEqual(["guest_gallery_opened", "guest_gallery_opened", "guest_second_beat_attempted"]);
    // «Not now» deja la galería como estaba, con sus dos beats.
    await click(button("Not now"));
    expect(host.querySelector('[role="dialog"][aria-label="Create your account"]')).toBeNull();
    expect(host.querySelectorAll("[data-card]")).toHaveLength(1);
    expect(await box.list()).toHaveLength(2);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("un MP3 arrastrado enseña dónde soltarlo; soltado con la caja llena pide la cuenta", async () => {
    const drag = async (type: string) => {
      const event = new Event(type, { cancelable: true, bubbles: true });
      const file = new File(["audio"], "nuevo.mp3", { type: "audio/mpeg" });
      Object.defineProperty(event, "dataTransfer", { value: { types: ["Files"], files: [file], items: [{ kind: "file", type: "audio/mpeg" }] } });
      await act(async () => { window.dispatchEvent(event); await new Promise((resolve) => setTimeout(resolve, 0)); });
    };
    await box.add({ file: audio(), fileName: "a.mp3", meta: meta("A") });
    await box.add({ file: audio(), fileName: "b.mp3", meta: meta("B") });
    await open();
    await drag("dragover");
    expect(host.querySelector('[data-testid="catalog-drop-overlay"]')?.textContent).toBe("Drop here to add it as a new beat");
    await drag("drop");
    expect(host.querySelector('[data-testid="catalog-drop-overlay"]')).toBeNull();
    expect(host.querySelector('[role="dialog"][aria-label="Create your account"]')).not.toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("al salir de la galería el beat que sonaba se detiene y su reproductor se libera", async () => {
    const made: HTMLAudioElement[] = [];
    const RealAudio = globalThis.Audio;
    vi.stubGlobal("Audio", function Audio() { const element = new RealAudio(); made.push(element); return element; });
    const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async () => {});
    vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
    await box.add({ file: audio(), fileName: "a.mp3", meta: meta("A") });
    await open();
    await click(host.querySelector('[aria-label="Play A"]'));
    expect(made).toHaveLength(1);
    expect(made[0].getAttribute("src") ?? made[0].src).toContain("blob:local-");
    pause.mockClear();
    await act(async () => root.unmount()); root = createRoot(host);
    expect(pause).toHaveBeenCalled();
    expect(made[0].getAttribute("src")).toBeNull();
    vi.restoreAllMocks();
  });
  it("avisa cuando el navegador no pudo guardar el beat", async () => {
    await box.add({ file: audio(), fileName: "a.mp3", meta: meta("A") });
    await open();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("could not save your beat");
  });
});
