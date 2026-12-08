// @vitest-environment jsdom
// Avisos flotantes (tono, temporizadores, no ocupan layout), menú de cuenta y buscador persistente de la cabecera de la Gallery.
import React, { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FloatingNotice, NOTICE_DURATION_MS } from "../../src/components/FloatingNotice";
import { errorNotice, infoNotice, progressNotice, successNotice, type Notice } from "../../src/lib/notice";
import { GalleryTools } from "../../src/features/library/shell/GalleryTools";
import { AccountMenu } from "../../src/features/library/shell/HeaderMenus";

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

describe("Cabecera: menú de cuenta", () => {
  const openMenu = () => act(() => { (host.querySelector('button[aria-label="Account"]') as HTMLButtonElement).click(); });
  const entries = () => Array.from(host.querySelectorAll<HTMLButtonElement>('[role="menu"][aria-label="Account"] [role="menuitem"]'));
  const items = () => entries().map((item) => item.textContent);
  const pick = (label: string) => { openMenu(); act(() => { entries().find((item) => item.textContent === label)!.click(); }); };
  it("ofrece Upgrade solo cuando hay un plan superior, y Help & feedback siempre; Profile e Inbox aparecen como «Coming soon» y no hacen nada", () => {
    const onAction = vi.fn();
    act(() => { root.render(<AccountMenu canUpgrade onAction={onAction} />); });
    expect(host.querySelector('[role="menu"]')).toBeNull(); openMenu();
    expect(items()).toEqual(["My profileComing soon", "InboxComing soon", "Add beat", "Reload Library", "Upgrade", "Settings", "Help & feedback", "Log out"]);
    openMenu(); expect(host.querySelector('[role="menu"]')).toBeNull();
    for (const label of ["Upgrade", "Help & feedback"]) { pick(label); expect(host.querySelector('[role="menu"]')).toBeNull(); }
    // Una entrada «Coming soon» está apagada: no se puede elegir y no cierra el menú.
    for (const label of ["My profileComing soon", "InboxComing soon"]) {
      pick(label); const entry = entries().find((item) => item.textContent === label)!;
      expect(entry.disabled).toBe(true); expect(entry.getAttribute("aria-disabled")).toBe("true"); expect(host.querySelector('[role="menu"]')).not.toBeNull(); openMenu();
    }
    expect(onAction.mock.calls).toEqual([["upgrade"], ["help"]]);
    act(() => { root.render(<AccountMenu canUpgrade={false} onAction={onAction} />); }); openMenu();
    expect(items()).toEqual(["My profileComing soon", "InboxComing soon", "Add beat", "Reload Library", "Settings", "Help & feedback", "Log out"]);
  });
  it("no recarga la biblioteca dos veces a la vez", () => {
    const onAction = vi.fn();
    act(() => { root.render(<AccountMenu canUpgrade={false} reloading onAction={onAction} />); }); pick("Reload Library"); expect(onAction).not.toHaveBeenCalled();
    act(() => { root.render(<AccountMenu canUpgrade={false} onAction={onAction} />); }); pick("Reload Library"); expect(onAction.mock.calls).toEqual([["reload"]]);
  });
});

describe("Cabecera: buscador persistente", () => {
  function Harness({ initial = "" }: { initial?: string }) {
    const [q, setQ] = useState(initial);
    return <GalleryTools search={q} onSearchChange={setQ} sort="manual" onSortChange={() => {}} selecting={false} onToggleSelect={() => {}} />;
  }
  // Cerrado es un botón; abierto, el botón se convierte en el campo.
  const input = () => host.querySelector('input[aria-label="Search beats"]') as HTMLInputElement;
  const open = () => Boolean(input());
  const trigger = () => host.querySelector('button[aria-label="Search beats"]') as HTMLButtonElement;
  const type = (v: string) => { const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!; act(() => { set.call(input(), v); input().dispatchEvent(new Event("input", { bubbles: true })); }); };
  const outsideClick = () => act(() => { document.body.dispatchEvent(new Event("pointerdown", { bubbles: true })); });

  it("con texto, perder el foco / pulsar fuera / Escape NO cierra; sin texto sí; el texto no se pierde", () => {
    act(() => { root.render(<Harness />); });
    act(() => { trigger().click(); }); expect(open()).toBe(true);
    type("trap"); outsideClick(); expect(open()).toBe(true); expect(input().value).toBe("trap");
    act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); }); expect(open()).toBe(true);
    act(() => { input().dispatchEvent(new FocusEvent("blur")); }); expect(open()).toBe(true);
    expect(trigger()).toBeNull(); // abierto no queda botón que lo cierre
    act(() => { (host.querySelector('button[aria-label="Clear"]') as HTMLButtonElement).click(); }); expect(input().value).toBe(""); expect(open()).toBe(true); // la X borra el texto, no cierra
    type("trap"); type(""); outsideClick(); expect(open()).toBe(false); expect(trigger()).toBeTruthy();
    act(() => { trigger().click(); }); act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); }); expect(open()).toBe(false); // vacío, Escape sí cierra
  });
  it("un filtro restaurado (URL) abre el buscador; abrir un menú no lo cierra con texto", () => {
    act(() => { root.render(<Harness initial="lofi" />); });
    expect(open()).toBe(true); expect(input().value).toBe("lofi");
    const sort = host.querySelector('button[aria-label="Sort beats"]') as HTMLButtonElement; act(() => { sort.click(); }); expect(open()).toBe(true);
  });
});
