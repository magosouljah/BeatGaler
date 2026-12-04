import React, { useEffect, useState } from "react";
import { sanitizeUserVisibleText } from "../lib/userVisibleError";
import {
  deleteBeatGalerAccount, exportBeatGalerAccount, listBeatGalerSessions, regenerateMfaRecoveryCodes,
  revokeAllBeatGalerSessions, revokeBeatGalerSession, type BeatGalerAccount, type BeatGalerSessionInfo,
} from "../features/auth/webSession";
import MfaRecoveryCodes, { downloadTextFile } from "./MfaRecoveryCodes";
import { ACCOUNT_DELETION_ENABLED } from "./accountDeletionPolicy";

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

// Sessions, data export, recovery-code replacement and account deletion (off until the retention policy is confirmed).
export default function AccountSecurityActions({ account, reauth, card, buttonStyle, fieldStyle }: {
  account: BeatGalerAccount;
  reauth: (password: string, mfaCode: string) => Promise<string>;
  card: (children: React.ReactNode) => React.ReactNode;
  buttonStyle: React.CSSProperties;
  fieldStyle: React.CSSProperties;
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

  const small = { ...buttonStyle, padding: "6px 9px", fontSize: 10 };
  const statusView = (form: Form) => status?.form === form ? <div data-account-status={form} style={{ marginTop: 10 }}>
    {status.message && <div role="status" style={{ color: "#83a783", fontSize: 11 }}>{status.message}</div>}
    {status.error && <div role="alert" style={{ padding: 10, border: "1px solid #542020", background: "#241010", borderRadius: 8, color: "#e6a0a0", fontSize: 11 }}>{sanitizeUserVisibleText(status.error)}</div>}
  </div> : null;

  return <>
    {card(<div data-settings-sessions="">
      <div style={{ fontSize: 14, fontWeight: 600 }}>Sessions</div>
      <div style={{ color: "#5d5d5d", fontSize: 11, marginTop: 4, marginBottom: 8 }}>Browsers and devices signed in to this account.</div>
      {sessions === null && <div style={{ color: "#555", fontSize: 11 }}>Loading…</div>}
      {(sessions ?? []).map(session => <div key={session.id} data-session-id={session.id} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 16, padding: "10px 0", borderBottom: "1px solid #1c1c1c" }}>
        <div>
          <div style={{ color: "#ccc", fontSize: 12 }}>{clientLabel(session.client_kind)}{session.current && <span style={{ color: "#7b9b7b", fontSize: 10, marginLeft: 8 }}>This session</span>}</div>
          <div style={{ color: "#555", fontSize: 10, marginTop: 3 }}>Signed in {when(session.created_at)} · Last active {when(session.last_seen_at)}</div>
        </div>
        <button disabled={busy} onClick={() => void revoke(session)} style={small}>Sign out</button>
      </div>)}
      <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
        <button disabled={busy || !others.length} onClick={() => void revokeOthers()} style={buttonStyle}>Sign out other sessions</button>
        <button disabled={busy || !sessions?.length} onClick={() => void run("sessions", async () => { await revokeAllBeatGalerSessions(); })} style={{ ...buttonStyle, color: "#c98787" }}>Sign out everywhere</button>
      </div>
      {statusView("sessions")}
    </div>)}

    {card(<div data-settings-account-data="">
      <div style={{ fontSize: 14, fontWeight: 600 }}>Your data</div>
      <div style={{ color: "#5d5d5d", fontSize: 11, marginTop: 4, marginBottom: 12 }}>These actions require a fresh identity check each time.</div>
      {account.has_password ? <>
        <input type="password" placeholder="Current password to confirm these actions" value={password} onChange={e => setPassword(e.target.value)} autoComplete="current-password" style={fieldStyle}/>
        {account.mfa_enabled && <input placeholder="Authenticator or recovery code" value={mfaCode} onChange={e => setMfaCode(e.target.value.trim())} autoComplete="one-time-code" style={{ ...fieldStyle, marginTop: 8 }}/>}
      </> : <div style={{ color: "#777", fontSize: 11 }}>You will confirm with a connected provider.</div>}
      <div style={{ display: "flex", gap: 8, marginTop: 10, flexWrap: "wrap" }}>
        <button disabled={busy} onClick={() => void exportData()} style={buttonStyle}>Export account data</button>
        {account.mfa_enabled && <button disabled={busy || !!codes} onClick={() => void regenerate()} style={buttonStyle}>Regenerate recovery codes</button>}
      </div>
      {codes && <MfaRecoveryCodes codes={codes} buttonStyle={buttonStyle} onDone={() => setCodes(null)}/>}
      <div style={{ marginTop: 16, paddingTop: 14, borderTop: "1px solid #1c1c1c" }}>
        {!confirmDelete ? <button disabled={busy || !ACCOUNT_DELETION_ENABLED} onClick={() => { setDeleteText(""); setConfirmDelete(true); }} style={{ ...buttonStyle, color: "#c98787", opacity: ACCOUNT_DELETION_ENABLED ? 1 : 0.5, cursor: ACCOUNT_DELETION_ENABLED ? "pointer" : "default" }}>Delete account</button>
          : <div style={{ padding: 12, border: "1px solid #2a2222", background: "#151111", borderRadius: 8 }}>
            <div style={{ color: "#777", fontSize: 10, lineHeight: 1.45, marginBottom: 8 }}>This deletes your BeatGaler account and signs out every session. Type DELETE to confirm.</div>
            <input placeholder="Type DELETE" value={deleteText} onChange={e => setDeleteText(e.target.value)} autoComplete="off" style={fieldStyle}/>
            <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
              <button disabled={busy} onClick={deleteAccount} style={{ ...buttonStyle, color: "#c98787" }}>Delete permanently</button>
              <button disabled={busy} onClick={() => { setDeleteText(""); setConfirmDelete(false); }} style={buttonStyle}>Cancel</button>
            </div>
          </div>}
        {!ACCOUNT_DELETION_ENABLED && <div style={{ color: "#555", fontSize: 10, marginTop: 6 }}>Account deletion will be available once the data retention policy is confirmed.</div>}
      </div>
      {statusView("data")}
    </div>)}
  </>;
}
