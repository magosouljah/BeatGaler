import { useEffect, useState } from "react";
import { Button, Row } from "../design-system/components";
import {
  deleteBeatGalerAccount, exportBeatGalerAccount, listBeatGalerSessions, regenerateMfaRecoveryCodes,
  revokeAllBeatGalerSessions, revokeBeatGalerSession, type BeatGalerAccount, type BeatGalerSessionInfo,
} from "../features/auth/webSession";
import MfaRecoveryCodes, { downloadTextFile } from "./MfaRecoveryCodes";
import { ACCOUNT_DELETION_ENABLED } from "./accountDeletionPolicy";
import type { AccountSettings } from "./SettingsAccount";
import { FormActions, FormBlock, FormNote, IdentityFields, PlaceStatus, SettingsField } from "./settingsParts";

const when = (iso?: string | null) => iso ? new Date(iso).toLocaleString() : "never";
// The server only says what kind of client a session is; this browser can name itself.
function thisBrowser(): string {
  const agent = navigator.userAgent;
  const browser = /Edg\//.test(agent) ? "Edge" : /OPR\//.test(agent) ? "Opera" : /Firefox\//.test(agent) ? "Firefox"
    : /Chrome\//.test(agent) ? "Chrome" : /Safari\//.test(agent) ? "Safari" : "Web browser";
  const system = /Windows/.test(agent) ? "Windows" : /Android/.test(agent) ? "Android" : /iPhone|iPad/.test(agent) ? "iOS"
    : /Mac OS X/.test(agent) ? "macOS" : /Linux/.test(agent) ? "Linux" : "";
  return system ? `${browser} on ${system}` : browser;
}
const sessionName = (session: BeatGalerSessionInfo) =>
  session.client_kind === "web" ? (session.current ? thisBrowser() : "Web browser") : session.client_kind === "desktop" ? "Desktop app" : "Unknown device";

// The rows of Account that act on the whole account: sessions (listed on demand), recovery codes, data export and deletion
// (immediate, see accountDeletionPolicy.ts). Each asks for the identity check inside its own form.
export default function AccountSecurityActions({ model: m, account }: { model: AccountSettings; account: BeatGalerAccount }) {
  const [sessions, setSessions] = useState<BeatGalerSessionInfo[] | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [deleteText, setDeleteText] = useState("");
  const { busy } = m;
  const sessionsOpen = m.openForm === "sessions";
  const others = (sessions ?? []).filter(session => !session.current);
  const identity = account.has_password && <IdentityFields code={!!account.mfa_enabled} value={m.identity} onChange={m.setIdentity} />;

  const loadSessions = async () => setSessions(await listBeatGalerSessions());
  useEffect(() => {
    if (sessionsOpen) void m.run("sessions", loadSessions).finally(() => setSessions(now => now ?? []));
    else setSessions(null);
  }, [sessionsOpen]);

  const revoke = (session: BeatGalerSessionInfo) => m.run("sessions", async () => {
    // Signing out this session ends it here too: the app returns to the sign-in page.
    if ((await revokeBeatGalerSession(session.id)).current_revoked) return;
    await loadSessions();
    return "Session signed out.";
  });
  const revokeOthers = () => m.run("sessions", async () => {
    let count = 0;
    try { for (const session of others) { await revokeBeatGalerSession(session.id); count += 1; } }
    finally { await loadSessions(); }
    return `${count} other session${count === 1 ? "" : "s"} signed out.`;
  });
  const exportData = () => m.run("export", async () => {
    const data = await exportBeatGalerAccount(await m.permit());
    const day = String(data.exported_at || "").slice(0, 10) || "now";
    downloadTextFile(`beatgaler-account-export-${day}.json`, `${JSON.stringify(data.export, null, 2)}\n`, "application/json");
    m.closeForm();
    return "Account data downloaded.";
  });
  const regenerate = () => m.run("codes", async () => {
    const next = await regenerateMfaRecoveryCodes(await m.permit());
    if (!next.length) throw new Error("No recovery codes were returned. Try again.");
    setCodes(next);
    m.closeForm();
  });
  const deleteAccount = () => m.run("delete", async () => {
    if (deleteText.trim() !== "DELETE") throw new Error("Type DELETE to confirm.");
    await deleteBeatGalerAccount(await m.permit());
  });

  return <>
    <div data-settings-sessions="">
      <Row hover={false} title="Sessions"
        end={<Button size={36} aria-expanded={sessionsOpen} onClick={() => m.toggle("sessions")}>Manage sessions</Button>} />
      {sessionsOpen && <>
        {sessions === null && <Row hover={false} title="Loading…" />}
        {(sessions ?? []).map(session => <div key={session.id} data-session-id={session.id}>
          <Row hover={false} title={<>{sessionName(session)}{session.current && <em className="bgst-tag">This device</em>}</>}
            note={`Signed in ${when(session.created_at)} · Last active ${when(session.last_seen_at)}`}
            end={<Button size={36} disabled={busy} onClick={() => void revoke(session)}>Sign out</Button>} />
        </div>)}
        {!!sessions?.length && <FormBlock name="sessions">
          <FormActions>
            {others.length > 0 && <Button size={36} disabled={busy} onClick={() => void revokeOthers()}>Sign out other sessions</Button>}
            <Button size={36} variant="danger" disabled={busy} onClick={() => void m.run("sessions", async () => { await revokeAllBeatGalerSessions(); })}>Sign out everywhere</Button>
          </FormActions>
        </FormBlock>}
      </>}
      <PlaceStatus status={m.status} place="sessions" />
    </div>

    <div data-settings-account-data="">
      {account.mfa_enabled && <>
        <Row hover={false} title="Recovery codes"
          end={<Button size={36} disabled={!!codes} aria-expanded={m.openForm === "codes"} onClick={() => m.toggle("codes")}>Regenerate</Button>} />
        {m.openForm === "codes" && <FormBlock name="codes">
          <FormNote>The previous codes stop working.</FormNote>
          {identity}
          <FormActions><Button size={36} variant="primary" disabled={busy} onClick={() => void regenerate()}>Regenerate codes</Button></FormActions>
        </FormBlock>}
        {codes && <MfaRecoveryCodes codes={codes} onDone={() => setCodes(null)} />}
        <PlaceStatus status={m.status} place="codes" />
      </>}

      {/* With a password the identity check opens under the row; without one the provider asks. */}
      <Row hover={false} title="Export data"
        end={<Button size={36} disabled={busy} aria-expanded={m.openForm === "export"} onClick={() => account.has_password ? m.toggle("export") : void exportData()}>Export</Button>} />
      {m.openForm === "export" && <FormBlock name="export">
        {identity}
        <FormActions><Button size={36} variant="primary" disabled={busy} onClick={() => void exportData()}>Download</Button></FormActions>
      </FormBlock>}
      <PlaceStatus status={m.status} place="export" />

      {ACCOUNT_DELETION_ENABLED && <>
        <Row hover={false} title="Delete account"
          end={<Button size={36} variant="danger" disabled={busy} aria-expanded={m.openForm === "delete"} onClick={() => { setDeleteText(""); m.toggle("delete"); }}>Delete</Button>} />
        {m.openForm === "delete" && <FormBlock name="delete">
          <FormNote tone="warn">This deletes your BeatGaler account and signs out every session. It cannot be undone.</FormNote>
          <SettingsField placeholder="Type DELETE" value={deleteText} onChange={setDeleteText} autoComplete="off" />
          {identity}
          <FormActions>
            <Button size={36} variant="confirm" disabled={busy} onClick={() => void deleteAccount()}>Delete permanently</Button>
            <Button size={36} disabled={busy} onClick={() => m.toggle("delete")}>Cancel</Button>
          </FormActions>
        </FormBlock>}
        <PlaceStatus status={m.status} place="delete" />
      </>}
    </div>
  </>;
}
