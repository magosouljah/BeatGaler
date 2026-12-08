// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SettingsHost as SettingsPanel } from "./settingsHost";

// The deletion switch is a client constant; the tests turn it on only where they say so.
const policy = vi.hoisted(() => ({ deletion: false }));
vi.mock("../../src/components/accountDeletionPolicy", () => ({
  get ACCOUNT_DELETION_ENABLED() { return policy.deletion; },
}));

const apiBase = window.location.origin + "/beatgaler-api";
const markerKey = "beatgaler:web-session-present:v1";
const csrfKey = "beatgaler:web-csrf:v1";
const password = "fake-current-password";
const permit = "fake-reauth-permit";
const codes = ["rcv_0011223344556677", "rcv_8899aabbccddeeff"];
const props = {
  currentFolder: null, showIncompleteWarnings: true, onIncompleteWarningsChanged() {},
  customCursorEnabled: true, onCustomCursorChanged() {}, telegramConnected: false,
  networkOnline: true, telegramUsername: null, async onDisconnectTelegram() {},
  onClose() {}, onFolderChanged() {},
  trashSource: {
    async listBeats() { return []; },
    async restoreBeat() { throw new Error("Unexpected restore"); },
    async purgeBeats() { throw new Error("Unexpected purge"); },
  },
};
const account = { id: "user", username: "user", storage_ready: true, email: "before@example.test", has_password: true, mfa_enabled: true };
const session = (id: string, current: boolean) => ({ id, current, created_at: "2026-12-01T10:00:00.000Z",
  expires_at: "2026-12-31T10:00:00.000Z", last_seen_at: "2026-12-03T10:00:00.000Z", client_kind: "web", installation_id: null });
const reply = (body: object, status = 200) => Response.json(body, { status });

describe("SettingsPanel Web · sesiones, exportación, códigos y borrado de cuenta", () => {
  let root: Root;
  let host: HTMLDivElement;
  let requests: Array<{ route: string; body: Record<string, unknown> }>;
  let routes: Record<string, () => Response | Promise<Response>>;
  let unexpected: string[];
  let events: string[];
  let sessions: ReturnType<typeof session>[];

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    policy.deletion = false;
    localStorage.clear(); sessionStorage.clear();
    localStorage.setItem(markerKey, "1");
    sessionStorage.setItem(csrfKey, "fake-csrf");
    requests = []; unexpected = []; events = [];
    sessions = [session("s-current", true), session("s-other-1", false), session("s-other-2", false)];
    const dispatch = window.dispatchEvent.bind(window);
    vi.spyOn(window, "dispatchEvent").mockImplementation(event => { events.push(event.type); return dispatch(event); });
    routes = {
      "/auth/account": () => reply({ user: account }),
      "/auth/sessions": () => reply({ ok: true, sessions }),
      "/plans/me": () => reply({ plan: { effective_plan_id: "free", label: "Free" } }),
      "/plans/catalog": () => reply({ plans: [] }),
      "/billing/portal/availability": () => reply({ available: false }),
      "/auth/reauth": () => reply({ ok: true, reauth_token: permit }),
    };
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
      const route = url.startsWith(apiBase) ? url.slice(apiBase.length) : url;
      requests.push({ route, body: JSON.parse(String(init.body ?? "{}")) });
      const handler = routes[route];
      if (handler) return handler();
      unexpected.push(route);
      throw new Error(`Unexpected fake API request: ${route}`);
    }));
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks(); vi.unstubAllGlobals();
    localStorage.clear(); sessionStorage.clear();
    expect(unexpected).toEqual([]);
  });

  // The email and password forms open under their row ("Change"); the tests work with both open.
  const mount = async () => {
    await act(async () => root.render(<SettingsPanel {...props} />));
    await act(async () => host.querySelectorAll<HTMLButtonElement>("button[data-account-open]").forEach(item => item.click()));
  };
  const mfaSwitch = () => host.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Two-step verification"]')!;
  const scope = (name: string) => host.querySelector<HTMLElement>(`[data-settings-${name}]`)!;
  const button = (label: string, within: ParentNode = host) => {
    const node = Array.from(within.querySelectorAll("button")).find(item => item.textContent?.trim() === label);
    expect(node, label).toBeDefined();
    return node!;
  };
  const click = async (label: string, within?: ParentNode) => act(async () => button(label, within).click());
  const fill = async (label: string, value: string, within: ParentNode = scope("account-data")) => act(async () => {
    const input = within.querySelector<HTMLInputElement>(`input[placeholder="${label}"]`);
    expect(input, label).not.toBeNull();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input!.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const payloads = (route: string) => requests.filter(request => request.route === route).map(request => request.body);
  const statusOf = (form: string) => host.querySelector(`[data-account-status="${form}"]`)?.textContent ?? "";
  const signedOut = () => events.filter(type => type === "beatgaler:account-logged-out").length;
  const identity = async () => { await fill("Current password to confirm these actions", password); await fill("Authenticator or recovery code", "123456"); };
  const captureDownloads = () => {
    const files: Array<{ name: string; blob: Blob }> = [];
    let pending: Blob | null = null;
    URL.createObjectURL = vi.fn((blob: Blob) => { pending = blob; return "blob:fake"; }) as typeof URL.createObjectURL;
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { files.push({ name: this.download, blob: pending! }); });
    return files;
  };

  it("lista las sesiones y cierra otra sin cerrar la actual; el error del servidor se muestra", async () => {
    routes["/auth/sessions/revoke"] = () => {
      sessions = sessions.filter(item => item.id !== "s-other-1");
      return reply({ ok: true, revoked_session_id: "s-other-1", current_revoked: false });
    };
    await mount();
    const list = scope("sessions");
    expect(list.querySelectorAll("[data-session-id]")).toHaveLength(3);
    expect(list.querySelector('[data-session-id="s-current"]')!.textContent).toContain("This session");
    expect(list.querySelector('[data-session-id="s-other-1"]')!.textContent).not.toContain("This session");

    await click("Sign out", list.querySelector('[data-session-id="s-other-1"]')!);
    expect(payloads("/auth/sessions/revoke")).toEqual([{ session_id: "s-other-1" }]);
    expect(statusOf("sessions")).toContain("Session signed out.");
    expect(list.querySelector('[data-session-id="s-other-1"]')).toBeNull();
    expect(signedOut()).toBe(0);
    expect(localStorage.getItem(markerKey)).toBe("1");

    routes["/auth/sessions/revoke"] = () => reply({ error: "Session was not found.", code: "SESSION_NOT_FOUND" }, 404);
    await click("Sign out", list.querySelector('[data-session-id="s-other-2"]')!);
    expect(statusOf("sessions")).toContain("Session was not found.");
    expect(signedOut()).toBe(0);
  });

  it("cerrar la sesión actual termina esta sesión del navegador", async () => {
    routes["/auth/sessions/revoke"] = () => reply({ ok: true, revoked_session_id: "s-current", current_revoked: true });
    await mount();
    await click("Sign out", scope("sessions").querySelector('[data-session-id="s-current"]')!);
    expect(payloads("/auth/sessions/revoke")).toEqual([{ session_id: "s-current" }]);
    expect(signedOut()).toBe(1);
    expect(localStorage.getItem(markerKey)).toBeNull();
  });

  it("cierra solo las demás sesiones una a una, y «en todas partes» usa revoke-all y sale", async () => {
    routes["/auth/sessions/revoke"] = () => reply({ ok: true, current_revoked: false });
    await mount();
    await click("Sign out other sessions");
    expect(payloads("/auth/sessions/revoke")).toEqual([{ session_id: "s-other-1" }, { session_id: "s-other-2" }]);
    expect(statusOf("sessions")).toContain("2 other sessions signed out.");
    expect(signedOut()).toBe(0);

    routes["/auth/sessions/revoke-all"] = () => reply({ ok: true, revoked_count: 3, current_revoked: true });
    await click("Sign out everywhere");
    expect(payloads("/auth/sessions/revoke-all")).toEqual([{}]);
    expect(signedOut()).toBe(1);
    expect(localStorage.getItem(markerKey)).toBeNull();
  });

  it("exporta los datos con un permiso nuevo y descarga JSON; sin identidad o con permiso caducado no descarga", async () => {
    const files = captureDownloads();
    const exported = { ok: true, receipt_id: "export_abc", exported_at: "2026-12-03T12:00:00.000Z", export: { account: { id: "user" } } };
    routes["/auth/account/export"] = () => reply({ error: "Recent reauthentication is required.", code: "REAUTH_REQUIRED" }, 401);
    await mount();
    await click("Export account data");
    expect(statusOf("data")).toContain("Enter your current password to confirm your identity.");
    expect(payloads("/auth/reauth")).toHaveLength(0);
    expect(payloads("/auth/account/export")).toHaveLength(0);

    await identity();
    await click("Export account data");
    expect(payloads("/auth/reauth")).toEqual([{ password, mfaCode: "123456" }]);
    expect(payloads("/auth/account/export")).toEqual([{ reauthToken: permit }]);
    expect(statusOf("data")).toContain("Confirm your identity again and retry.");
    expect(files).toHaveLength(0);

    routes["/auth/account/export"] = () => reply(exported);
    await identity();
    await click("Export account data");
    expect(statusOf("data")).toContain("Account data downloaded.");
    expect(files.map(file => file.name)).toEqual(["beatgaler-account-export-2026-12-03.json"]);
    expect(files[0].blob.type).toBe("application/json");
    const text = await new Promise<string>(resolve => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.readAsText(files[0].blob); });
    expect(JSON.parse(text)).toEqual({ receipt_id: "export_abc", exported_at: exported.exported_at, export: exported.export });
    const field = scope("account-data").querySelector<HTMLInputElement>('input[placeholder="Current password to confirm these actions"]')!;
    expect(field.value).toBe("");

    routes["/auth/account/export"] = () => reply({ error: "Session validation is temporarily unavailable.", code: "SESSION_AUTHORITY_UNAVAILABLE" }, 503);
    await identity();
    await click("Export account data");
    expect(statusOf("data")).toContain("Session validation is temporarily unavailable.");
    expect(files).toHaveLength(1);
  });

  it("regenera los códigos de recuperación con reautenticación y los muestra una vez", async () => {
    routes["/auth/reauth"] = () => reply({ error: "Reauthentication failed.", code: "REAUTH_FAILED" }, 401);
    routes["/auth/mfa/recovery/regenerate"] = () => reply({ ok: true, recovery_codes: codes });
    await mount();
    await identity();
    await click("Regenerate recovery codes");
    expect(statusOf("data")).toContain("Your current password or authenticator code is incorrect.");
    expect(payloads("/auth/mfa/recovery/regenerate")).toHaveLength(0);

    routes["/auth/reauth"] = () => reply({ ok: true, reauth_token: permit });
    await identity();
    await click("Regenerate recovery codes");
    expect(payloads("/auth/mfa/recovery/regenerate")).toEqual([{ reauthToken: permit }]);
    const view = scope("account-data").querySelector('[data-testid="mfa-recovery-codes"]')!;
    expect(Array.from(view.querySelectorAll("li")).map(item => item.textContent)).toEqual(codes);
    expect(statusOf("data")).toContain("The previous codes no longer work.");
    expect(button("Regenerate recovery codes").disabled).toBe(true);
    expect(JSON.stringify([{ ...localStorage }, { ...sessionStorage }])).not.toContain(codes[0]);
  });

  it("con el interruptor apagado el borrado está deshabilitado y nunca llama al servidor", async () => {
    await mount();
    await identity();
    const remove = button("Delete account");
    expect(remove.disabled).toBe(true);
    expect(scope("account-data").textContent).toContain("Account deletion will be available once the data retention policy is confirmed.");
    await act(async () => remove.click());
    expect(scope("account-data").querySelector('input[placeholder="Type DELETE"]')).toBeNull();
    expect(payloads("/auth/account/delete")).toHaveLength(0);
    expect(payloads("/auth/reauth")).toHaveLength(0);
  });

  it("con el interruptor encendido pide DELETE, reautentica y borra; la falta de política se explica", async () => {
    policy.deletion = true;
    routes["/auth/account/delete"] = () => reply({ error: "Account deletion retention policy requires an explicit owner/legal decision.", code: "ACCOUNT_RETENTION_POLICY_REQUIRED" }, 503);
    await mount();
    expect(scope("account-data").textContent).not.toContain("once the data retention policy is confirmed");
    await click("Delete account");
    await fill("Type DELETE", "delete");
    await click("Delete permanently");
    expect(statusOf("data")).toContain("Type DELETE to confirm.");
    expect(payloads("/auth/reauth")).toHaveLength(0);

    await identity();
    await fill("Type DELETE", "DELETE");
    await click("Delete permanently");
    expect(payloads("/auth/account/delete")).toEqual([{ reauthToken: permit }]);
    expect(statusOf("data")).toContain("Account deletion is not available yet.");
    expect(signedOut()).toBe(0);

    routes["/auth/account/delete"] = () => reply({ ok: true, deleted: true, receipt: { id: "delete_abc", retention_days: 0 } });
    await identity();
    await click("Delete permanently");
    expect(payloads("/auth/reauth")).toEqual([{ password, mfaCode: "123456" }, { password, mfaCode: "123456" }]);
    expect(payloads("/auth/account/delete")).toEqual([{ reauthToken: permit }, { reauthToken: permit }]);
    expect(signedOut()).toBe(1);
    expect(localStorage.getItem(markerKey)).toBeNull();
  });

  it("desactivar MFA acepta un código de 6 cifras y el email nuevo puede contener «s»", async () => {
    routes["/auth/mfa/disable"] = () => reply({ ok: true });
    routes["/auth/email/change/start"] = () => reply({ ok: true });
    await mount();
    expect(mfaSwitch().getAttribute("aria-checked")).toBe("true");
    await act(async () => mfaSwitch().click());
    await fill("6-digit authenticator code", "246810", host);
    await click("Confirm disable");
    expect(payloads("/auth/mfa/disable")).toEqual([{ code: "246810" }]);

    const emailCard = host.querySelector<HTMLInputElement>('input[placeholder="New email"]')!.closest<HTMLElement>("[data-account-form]")!;
    await fill("New email", "sam.smith@example.test", emailCard);
    await fill("Type new email again", "sam.smith@example.test", emailCard);
    await fill("Current password to confirm identity", password, emailCard);
    await fill("Authenticator or recovery code", "135790", emailCard);
    await click("Send confirmation to new email");
    expect(payloads("/auth/email/change/start")).toEqual([{ email: "sam.smith@example.test", reauthToken: permit }]);
  });
});
