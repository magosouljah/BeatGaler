import { useEffect, useState } from "react";
import { Button, List, Row } from "../design-system/components";
import {
  deleteBeatGalerAccount, exportBeatGalerAccount, listBeatGalerSessions, regenerateMfaRecoveryCodes,
  revokeAllBeatGalerSessions, revokeBeatGalerSession, type BeatGalerAccount, type BeatGalerSessionInfo,
} from "../features/auth/webSession";
import MfaRecoveryCodes, { downloadTextFile } from "./MfaRecoveryCodes";
import { ACCOUNT_DELETION_ENABLED } from "./accountDeletionPolicy";
import { FormActions, FormBlock, FormNote, FormStatus, PaneLabel, SettingsField } from "./settingsParts";

type Form = "sessions" | "data";
type Status = { form: Form; message?: string; error?: string } | null;

// A permit is single use and bound to this session: a stale or foreign one asks for a new identity check.
function actionError(error: any): string {
  const code = String(error?.code || "");
  if (code === "REAUTH_REQUIRED" || code === "REAUTH_SCOPE_DENIED") return "Confirm your identity again and retry.";
  if (code === "ACCOUNT_RETENTION_POLICY_REQUIRED") return "Account deletion is not available yet.";
  return String(error?.message || error);
}
const when = (iso?: string | null) => iso ? new Date(iso).toLocaleString() : "never";
const clientLabel = (kind?: string) => kind === "web" ? "Web browser" : kind === "desktop" ? "Desktop app" : "Other client";

// Sessions, data export, recovery-code replacement and account deletion (immediate, see accountDeletionPolicy.ts).
export default function AccountSecurityActions({ account, reauth }: {
  account: BeatGalerAccount;
  reauth: (password: string, mfaCode: string) => Promise<string>;
}) {
  const [sessions, setSessions] = useState<BeatGalerSessionInfo[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<Status>(null);
  const [password, setPassword] = useState("");
  const [mfaCode, setMfaCode] = useState("");
  const [codes, setCodes] = useState<string[] | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleteText, setDeleteText] = useState("");
  const others = (sessions ?? []).filter(session => !session.current);

  const loadSessions = async () => {
    try { setSessions(await listBeatGalerSessions()); }
    catch (e: any) { setSessions([]); setStatus({ form: "sessions", error: actionError(e) }); }
  };
  useEffect(() => { void loadSessions(); }, []);

  const run = async (form: Form, action: () => Promise<string | void>) => {
    setBusy(true); setStatus(null);
    try { const message = await action(); if (message) setStatus({ form, message }); }
    catch (e: any) { setStatus({ form, error: actionError(e) }); }
    finally { setBusy(false); }
  };
  const permit = async () => {
    const token = await reauth(password, mfaCode);
    setPassword(""); setMfaCode("");
    return token;
  };

  const revoke = (session: BeatGalerSessionInfo) => run("sessions", async () => {
    // Signing out this session ends it here too: the app returns to the sign-in page.
    if ((await revokeBeatGalerSession(session.id)).current_revoked) return;
    await loadSessions();
    return "Session signed out.";
  });
  const revokeOthers = () => run("sessions", async () => {
    let count = 0;
    try { for (const session of others) { await revokeBeatGalerSession(session.id); count += 1; } }
    finally { await loadSessions(); }
    return `${count} other session${count === 1 ? "" : "s"} signed out.`;
  });
  const exportData = () => run("data", async () => {
    const data = await exportBeatGalerAccount(await permit());
    const day = String(data.exported_at || "").slice(0, 10) || "now";
    downloadTextFile(`beatgaler-account-export-${day}.json`, `${JSON.stringify(data, null, 2)}\n`, "application/json");
    return "Account data downloaded.";
  });
  const regenerate = () => run("data", async () => {
    const next = await regenerateMfaRecoveryCodes(await permit());
    if (!next.length) throw new Error("No recovery codes were returned. Try again.");
    setCodes(next);
    return "New recovery codes issued. The previous codes no longer work.";
  });
  const deleteAccount = () => {
    if (!ACCOUNT_DELETION_ENABLED) return;
    if (deleteText.trim() !== "DELETE") return setStatus({ form: "data", error: "Type DELETE to confirm." });
    void run("data", async () => { await deleteBeatGalerAccount(await permit()); });
  };

  const statusView = (form: Form) => status?.form === form ? <FormStatus form={form} message={status.message} error={status.error} /> : null;

  return <>
    <PaneLabel>Sessions</PaneLabel>
    <List>
      <div data-settings-sessions="">
        {sessions === null && <Row hover={false} title="Loading…" note="Browsers and devices signed in to this account" />}
        {(sessions ?? []).map(session => <div key={session.id} data-session-id={session.id}>
          <Row hover={false} title={<>{clientLabel(session.client_kind)}{session.current && <em className="bgst-tag">This session</em>}</>}
            note={`Signed in ${when(session.created_at)} · Last active ${when(session.last_seen_at)}`}
            end={<Button size={36} disabled={busy} onClick={() => void revoke(session)}>Sign out</Button>} />
        </div>)}
        <FormBlock name="sessions">
          <FormActions>
            <Button size={36} disabled={busy || !others.length} onClick={() => void revokeOthers()}>Sign out other sessions</Button>
            <Button size={36} variant="danger" disabled={busy || !sessions?.length} onClick={() => void run("sessions", async () => { await revokeAllBeatGalerSessions(); })}>Sign out everywhere</Button>
          </FormActions>
          {statusView("sessions")}
        </FormBlock>
      </div>
    </List>

    <PaneLabel>Your data</PaneLabel>
    <List>
      <div data-settings-account-data="">
        <FormBlock name="data">
          <FormNote>These actions require a fresh identity check each time.</FormNote>
          {account.has_password ? <>
            <SettingsField type="password" placeholder="Current password to confirm these actions" value={password} onChange={setPassword} autoComplete="current-password" />
            {account.mfa_enabled && <SettingsField placeholder="Authenticator or recovery code" value={mfaCode} onChange={value => setMfaCode(value.trim())} autoComplete="one-time-code" />}
          </> : <FormNote>You will confirm with a connected provider.</FormNote>}
        </FormBlock>
        <Row hover={false} title="Account data" note="A copy of what BeatGaler keeps about your account"
          end={<Button size={36} disabled={busy} onClick={() => void exportData()}>Export account data</Button>} />
        {account.mfa_enabled && <Row hover={false} title="Recovery codes" note="New codes replace the previous ones"
          end={<Button size={36} disabled={busy || !!codes} onClick={() => void regenerate()}>Regenerate recovery codes</Button>} />}
        {codes && <MfaRecoveryCodes codes={codes} onDone={() => setCodes(null)}/>}
        <Row hover={false} title="Delete your account"
          note={ACCOUNT_DELETION_ENABLED ? "Deletes your BeatGaler account and signs out every session" : "Account deletion will be available once the data retention policy is confirmed."}
          end={!confirmDelete && <Button size={36} variant="danger" disabled={busy || !ACCOUNT_DELETION_ENABLED} onClick={() => { setDeleteText(""); setConfirmDelete(true); }}>Delete account</Button>} />
        {confirmDelete && <FormBlock name="delete">
          <FormNote>This deletes your BeatGaler account and signs out every session. Type DELETE to confirm.</FormNote>
          <SettingsField placeholder="Type DELETE" value={deleteText} onChange={setDeleteText} autoComplete="off" />
          <FormActions>
            <Button size={36} variant="confirm" disabled={busy} onClick={deleteAccount}>Delete permanently</Button>
            <Button size={36} disabled={busy} onClick={() => { setDeleteText(""); setConfirmDelete(false); }}>Cancel</Button>
          </FormActions>
        </FormBlock>}
        {statusView("data")}
      </div>
    </List>
  </>;
}
