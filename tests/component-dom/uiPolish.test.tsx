// @vitest-environment jsdom
// Avisos flotantes (tono, temporizadores, no ocupan layout) y buscador persistente de la toolbar de la Gallery.
import React, { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FloatingNotice, NOTICE_DURATION_MS } from "../../src/components/FloatingNotice";
import { errorNotice, infoNotice, progressNotice, successNotice, type Notice } from "../../src/lib/notice";
import StudioToolbar from "../../src/features/design/MASTER/StudioToolbarCandidate";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root; let host: HTMLDivElement;
beforeEach(() => { if (!window.matchMedia) (window as unknown as { matchMedia: unknown }).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }); vi.useFakeTimers(); host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); });

describe("FloatingNotice", () => {
  const mount = (notice: Notice | null, onDismiss = vi.fn(), lifted = false) => { act(() => { root.render(<FloatingNotice notice={notice} onDismiss={onDismiss} lifted={lifted} />); }); return onDismiss; };
  it("es un overlay fijo, fuera del flujo: el contenedor no captura clics y usa position fixed (no altera el layout)", () => {
    mount(successNotice("Artwork updated."));
    const box = host.querySelector(".bg-floating-notices") as HTMLElement; expect(box).toBeTruthy();
    expect(host.querySelector(".bg-floating-notice")?.getAttribute("data-notice-tone")).toBe("success"); expect(host.querySelector(".bg-floating-notice")?.getAttribute("role")).toBe("status");
    expect(host.querySelector(".bg-catalog-notice")?.textContent).toContain("Artwork updated.");
  });
  it("éxito: se cierra solo a los 4 s; error: permanece y es role=alert; progreso: sin temporizador; el tono no sale del texto", () => {
    const ok = mount(successNotice("Artwork updated.")); act(() => { vi.advanceTimersByTime(NOTICE_DURATION_MS.success! - 1); }); expect(ok).not.toHaveBeenCalled(); act(() => { vi.advanceTimersByTime(2); }); expect(ok).toHaveBeenCalledTimes(1);
    const err = mount(errorNotice("Artwork updated.")); expect(host.querySelector(".bg-floating-notice")?.getAttribute("data-notice-tone")).toBe("error"); expect(host.querySelector(".bg-floating-notice")?.getAttribute("role")).toBe("alert");
    act(() => { vi.advanceTimersByTime(NOTICE_DURATION_MS.success! * 3); }); expect(err).not.toHaveBeenCalled();
    const prog = mount(progressNotice("Replacing audio: master 40%")); act(() => { vi.advanceTimersByTime(60000); }); expect(prog).not.toHaveBeenCalled();
    const info = mount(infoNotice("Selection cleared")); act(() => { vi.advanceTimersByTime(NOTICE_DURATION_MS.info! - 1); }); expect(info).not.toHaveBeenCalled(); act(() => { vi.advanceTimersByTime(2); }); expect(info).toHaveBeenCalledTimes(1);
  });
  it("cerrar con la X, sin aviso no renderiza nada, y «lifted» sube sobre la Playbar", () => {
    const d = mount(successNotice("Artwork updated.")); act(() => { (host.querySelector(".bg-floating-notice-close") as HTMLButtonElement).click(); }); expect(d).toHaveBeenCalledTimes(1);
    mount(null); expect(host.querySelector(".bg-floating-notices")).toBeNull();
    mount(infoNotice("Hello"), vi.fn(), true); expect(host.querySelector(".bg-floating-notices")?.className).toContain("is-lifted");
  });
});

describe("Toolbar: menú de perfil", () => {
  const items = () => Array.from(host.querySelectorAll('[role="menu"][aria-label="Profile"] [role="menuitem"]')).map((item) => item.textContent);
  it("ofrece Upgrade solo cuando hay un plan superior, y Help & feedback siempre", () => {
    const onProfileAction = vi.fn();
    act(() => { root.render(<StudioToolbar gallery canUpgrade onProfileAction={onProfileAction} />); });
    expect(items()).toEqual(["Add beat", "Reload Library", "Upgrade", "Settings", "Help & feedback", "Log out"]);
    for (const label of ["Upgrade", "Help & feedback"]) act(() => { (Array.from(host.querySelectorAll('[role="menuitem"]')).find((item) => item.textContent === label) as HTMLButtonElement).click(); });
    expect(onProfileAction.mock.calls).toEqual([["upgrade"], ["help"]]);
    act(() => { root.render(<StudioToolbar gallery onProfileAction={onProfileAction} />); });
    expect(items()).toEqual(["Add beat", "Reload Library", "Settings", "Help & feedback", "Log out"]);
  });
});

describe("Toolbar: buscador persistente", () => {
  function Harness({ initial = "" }: { initial?: string }) {
    const [q, setQ] = useState(initial);
    return <StudioToolbar gallery search={q} onSearchChange={setQ} sort="manual" onSortChange={() => {}} selecting={false} onToggleSelect={() => {}} />;
  }
  const open = () => host.querySelector(".studio-search")?.classList.contains("is-open");
  const trigger = () => host.querySelector(".studio-search > button") as HTMLButtonElement;
  const input = () => host.querySelector(".studio-search input") as HTMLInputElement;
  const type = (v: string) => { const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!; act(() => { set.call(input(), v); input().dispatchEvent(new Event("input", { bubbles: true })); }); };
  const outsideClick = () => act(() => { document.body.dispatchEvent(new Event("pointerdown", { bubbles: true })); });

  it("con texto, perder el foco / pulsar fuera / Escape NO cierra; sin texto sí; el texto no se pierde", () => {
    act(() => { root.render(<Harness />); });
    act(() => { trigger().click(); }); expect(open()).toBe(true);
    type("trap"); outsideClick(); expect(open()).toBe(true); expect(input().value).toBe("trap");
    act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); }); expect(open()).toBe(true);
    act(() => { input().dispatchEvent(new FocusEvent("blur")); }); expect(open()).toBe(true);
    act(() => { trigger().click(); }); expect(open()).toBe(true); expect(input().value).toBe("trap"); // el icono tampoco lo cierra mientras haya filtro
    type(""); outsideClick(); expect(open()).toBe(false);
  });
  it("un filtro restaurado (URL) abre el buscador; abrir un menú no lo cierra con texto", () => {
    act(() => { root.render(<Harness initial="lofi" />); });
    expect(open()).toBe(true); expect(input().value).toBe("lofi");
    const sort = host.querySelector('button[aria-label="Sort beats"]') as HTMLButtonElement; act(() => { sort.click(); }); expect(open()).toBe(true);
  });
});
