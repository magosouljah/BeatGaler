// Settings → Account: who you are, how you sign in (email, password, two-step verification, X), your sessions and your data.
// `useAccountSettings` keeps the account and its forms while Settings is open, so changing pane does not lose them.
import { useEffect, useState } from "react";
import { Button, Icon, List, Row, Switch } from "../design-system/components";
import {
  beginMfaSetup, changeBeatGalerPassword, confirmBeatGalerEmailChange, disableMfa, disconnectOAuthProvider,
  enableMfa, getBeatGalerAccountInfo, oauthBeatGalerAccount,
  reauthenticateBeatGalerPassword, reauthenticateBeatGalerProvider, resendBeatGalerEmailChange, startBeatGalerEmailChange,
  type BeatGalerAccount, type OAuthProvider,
} from "../features/auth/webSession";
import { planStatus } from "../features/billing/billingPresentation";
import type { Plans } from "../features/billing/usePlans";
import { COMING_SOON } from "../features/library/shell/comingSoon";
import AccountSecurityActions from "./AccountSecurityActions";
import MfaRecoveryCodes from "./MfaRecoveryCodes";
import { FormActions, FormBlock, FormNote, FormStatus, Pane, SettingsField, SoonControl } from "./settingsParts";

// Account forms that show their own result next to their control.
type AccountForm = "x" | "providers" | "email" | "password" | "mfa";
const providerForm = (provider: OAuthProvider): AccountForm => provider === "x" ? "x" : "providers";
const VALID_EMAIL = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/;
const digits = (value: string) => value.replace(/\D/g, "").slice(0, 6);

export function useAccountSettings() {
  const [account, setAccount] = useState<BeatGalerAccount | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  // Loading the account is not a form: its failure must not replace, nor its success clear, a form's result.
  const [loadError, setLoadError] = useState<string | null>(null);
  // The account form whose result is shown next to it (null: the general status at the bottom of the pane).
  const [statusForm, setStatusForm] = useState<AccountForm | null>(null);
  // The forms that are open under their row.
  const [open, setOpen] = useState<{ email: boolean; password: boolean; providers: boolean }>({ email: false, password: false, providers: false });
  const [email, setEmail] = useState("");
  const [confirmEmail, setConfirmEmail] = useState("");
  const [emailChangePending, setEmailChangePending] = useState(false);
  const [emailChangeCode, setEmailChangeCode] = useState("");
  const [emailReauthPassword, setEmailReauthPassword] = useState("");
  const [emailReauthMfa, setEmailReauthMfa] = useState("");
  const [currentPassword, setCurrentPassword] = useState("");
  const [sensitivePassword, setSensitivePassword] = useState("");
  const [sensitiveMfa, setSensitiveMfa] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [mfaSecret, setMfaSecret] = useState<string | null>(null);
  const [mfaCode, setMfaCode] = useState("");
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [showDisableMfaConfirm, setShowDisableMfaConfirm] = useState(false);

  const refresh = async () => {
    try { const value = await getBeatGalerAccountInfo(); setAccount(value); setLoadError(null); }
    catch (e: any) { setLoadError(String(e?.message || e)); }
  };
  useEffect(() => { void refresh(); }, []);

  const setStatus = (nextMessage: string | null, nextError: string | null = null, form: AccountForm | null = null) => {
    setMessage(nextMessage); setError(nextError); setStatusForm(form);
  };
  const toggle = (form: keyof typeof open) => setOpen(now => ({ ...now, [form]: !now[form] }));

  // Confirms the identity with the current password. A refusal names what to fix instead of "Reauthentication failed.".
  const passwordReauth = async (password: string, mfa: string): Promise<string> => {
    if (!password) throw new Error("Enter your current password to confirm your identity.");
    if (account?.mfa_enabled && !mfa.trim()) throw new Error("Enter your authenticator or recovery code to confirm your identity.");
    try { return await reauthenticateBeatGalerPassword(password, mfa); }
    catch (e: any) {
      if ([400, 401, 403].includes(Number(e?.status))) throw new Error(account?.mfa_enabled ? "Your current password or authenticator code is incorrect." : "Your current password is incorrect.");
      throw e;
    }
  };
  const changeEmail = async () => {
    const fail = (text: string) => setStatus(null, text, "email");
    const next = email.trim().toLowerCase();
    if (!next) return fail("Enter your new email address.");
    if (!VALID_EMAIL.test(next)) return fail("Enter a valid email address.");
    if (next !== confirmEmail.trim().toLowerCase()) return fail("Email addresses do not match.");
    if (next === String(account?.email || "").trim().toLowerCase()) return fail("The new email must be different from the current email.");
    setBusy(true); setStatus(null, null, "email");
    try {
      const reauth = account?.has_password
        ? await passwordReauth(emailReauthPassword, emailReauthMfa)
        : await reauthenticateBeatGalerProvider(account?.providers?.google?.connected ? "google" : "x");
      await startBeatGalerEmailChange(email, reauth);
      setEmailReauthPassword(""); setEmailReauthMfa("");
      setEmailChangePending(true);
      setStatus("Check the new address for a confirmation code. Your current email remains active until confirmation.", null, "email");
    }
    catch (e: any) {
      if (["EMAIL_CHANGE_DELIVERY_FAILED", "EMAIL_CHANGE_DELIVERY_UNAVAILABLE"].includes(String(e?.code || ""))) {
        setEmailChangePending(true);
        setStatus(null, "The change is pending, but the message was not delivered. Retry the confirmation message shortly.", "email");
      } else fail(String(e?.message || e));
    }
    finally { setBusy(false); }
  };
  const confirmEmailChange = async () => {
    if (!emailChangeCode.trim()) return setStatus(null, "Enter the email confirmation code.", "email");
    setBusy(true); setStatus(null, null, "email");
    try {
      await confirmBeatGalerEmailChange(emailChangeCode.trim());
      setEmailChangePending(false); setEmailChangeCode(""); setEmail(""); setConfirmEmail("");
      setAccount(null);
      setStatus("Email updated. Sign in again with the new address.", null, "email");
    } catch (e: any) { setStatus(null, String(e?.message || e), "email"); }
    finally { setBusy(false); }
  };
  const resendEmailChange = async () => {
    setBusy(true); setStatus(null, null, "email");
    try { await resendBeatGalerEmailChange(); setStatus("A new confirmation message was requested.", null, "email"); }
    catch (e: any) { setStatus(null, String(e?.message || e), "email"); }
    finally { setBusy(false); }
  };
  const restartEmailChange = () => { setEmailChangePending(false); setEmailChangeCode(""); setStatus(null); };

  const changePassword = async () => {
    if (account?.has_password && !currentPassword) return setStatus(null, "Enter your current password.", "password");
    if (newPassword.length < 8) return setStatus(null, "New password must be at least 8 characters.", "password");
    if (newPassword !== confirmPassword) return setStatus(null, "New passwords do not match.", "password");
    setBusy(true); setStatus(null, null, "password");
    try {
      const reauth = account?.has_password ? "" : await reauthenticateBeatGalerProvider(account?.providers?.x?.connected ? "x" : "google");
      await changeBeatGalerPassword(currentPassword, newPassword, reauth);
      setCurrentPassword(""); setNewPassword(""); setConfirmPassword("");
      await refresh(); setStatus("Password updated.", null, "password");
    }
    catch (e: any) { setStatus(null, String(e?.message || e), "password"); }
    finally { setBusy(false); }
  };

  // A one-use permit: the password (and 2nd factor) when the account has one, otherwise a connected provider.
  const reauthIdentity = async (password: string, mfa: string): Promise<string> => {
    if (account?.has_password) return passwordReauth(password, mfa);
    const connected: OAuthProvider | null = account?.providers?.x?.connected ? "x"
      : account?.providers?.google?.connected ? "google" : null;
    if (!connected) throw new Error("Add a usable sign-in method before changing providers.");
    return reauthenticateBeatGalerProvider(connected);
  };
  const reauthForProviderAction = async (): Promise<string> => {
    if (account?.has_password && !sensitivePassword) throw new Error("Enter your current password under Sign-in methods to confirm your identity.");
    return reauthIdentity(sensitivePassword, sensitiveMfa);
  };
  // Connecting or disconnecting X: the identity check opens under the row the first time it is needed.
  const providerAction = async (provider: OAuthProvider, connect: boolean) => {
    setOpen(now => ({ ...now, providers: true }));
    setBusy(true); setStatus(null, null, providerForm(provider));
    try {
      const reauth = await reauthForProviderAction();
      if (connect) await oauthBeatGalerAccount(provider, true, reauth); else await disconnectOAuthProvider(provider, reauth);
      setSensitivePassword(""); setSensitiveMfa("");
      await refresh(); setStatus(`${provider === "x" ? "X" : "Google"} ${connect ? "connected" : "disconnected"}.`, null, providerForm(provider));
    }
    catch (e: any) { setStatus(null, String(e?.message || e), providerForm(provider)); }
    finally { setBusy(false); }
  };

  const beginMfa = async () => {
    setBusy(true); setStatus(null, null, "mfa");
    try { const result = await beginMfaSetup(); setMfaSecret(result.secret); setMfaCode(""); }
    catch (e: any) { setStatus(null, String(e?.message || e), "mfa"); }
    finally { setBusy(false); }
  };
  const confirmMfa = async () => {
    if (!/^\d{6}$/.test(mfaCode.trim())) return setStatus(null, "Enter the 6-digit code from your authenticator app.", "mfa");
    setBusy(true); setStatus(null, null, "mfa");
    try { const codes = await enableMfa(mfaCode); setMfaSecret(null); setRecoveryCodes(codes.length ? codes : null); setMfaCode(""); await refresh(); setStatus("Multi-factor authentication enabled.", null, "mfa"); }
    catch (e: any) { setStatus(null, String(e?.message || e), "mfa"); }
    finally { setBusy(false); }
  };
  const turnOffMfa = async () => {
    if (!/^\d{6}$/.test(mfaCode.trim())) return setStatus(null, "Enter the current 6-digit authenticator code to disable MFA.", "mfa");
    setBusy(true); setStatus(null, null, "mfa");
    try { await disableMfa(mfaCode); setMfaCode(""); setShowDisableMfaConfirm(false); await refresh(); setStatus("Multi-factor authentication disabled.", null, "mfa"); }
    catch (e: any) { setStatus(null, String(e?.message || e), "mfa"); }
    finally { setBusy(false); }
  };
  // The switch: on starts the setup (or leaves it), off asks for one current code. It rests while the new codes are on screen.
  const switchMfa = () => {
    if (busy || recoveryCodes) return;
    if (account?.mfa_enabled) { setMfaCode(""); setShowDisableMfaConfirm(shown => !shown); }
    else if (mfaSecret) { setMfaSecret(null); setMfaCode(""); }
    else void beginMfa();
  };

  return {
    account, busy, error, message, loadError, statusForm, open, toggle,
    email, setEmail, confirmEmail, setConfirmEmail, emailChangePending, emailChangeCode, setEmailChangeCode,
    emailReauthPassword, setEmailReauthPassword, emailReauthMfa, setEmailReauthMfa,
    currentPassword, setCurrentPassword, sensitivePassword, setSensitivePassword, sensitiveMfa, setSensitiveMfa,
    newPassword, setNewPassword, confirmPassword, setConfirmPassword,
    mfaSecret, mfaCode, setMfaCode, recoveryCodes, setRecoveryCodes, showDisableMfaConfirm, setShowDisableMfaConfirm,
    changeEmail, confirmEmailChange, resendEmailChange, restartEmailChange, changePassword, reauthIdentity, providerAction,
    confirmMfa, turnOffMfa, switchMfa,
  };
}

export function AccountPane({ model, plans, onViewPlans, onLogOut }: {
  model: ReturnType<typeof useAccountSettings>; plans: Plans; onViewPlans: () => void; onLogOut: () => void;
}) {
  const m = model;
  const { account, busy } = m;
  const hasProvider = !!account?.providers?.google?.connected || !!account?.providers?.x?.connected;
  const canChangeCredentials = !!account?.has_password || hasProvider;
  const xConnected = !!account?.providers?.x?.connected;
  const formStatus = (form: AccountForm) => m.statusForm === form ? <FormStatus form={form} message={m.message} error={m.error} /> : null;
  const identityCode = (value: string, onChange: (value: string) => void) =>
    <SettingsField placeholder="Authenticator or recovery code" value={value} onChange={next => onChange(next.trim())} autoComplete="one-time-code" />;
  const generalErrors = [m.statusForm === null ? m.error : null, m.loadError].filter((text, index, all): text is string => !!text && all.indexOf(text) === index);

  return (
    <Pane title="Account">
      <List>
        <Row hover={false}
          title={<><span data-beatgaler-username-target="true">{account?.official_username ? `@${account?.username || "…"}` : (account?.username || "…")}</span>{account?.official_username && <em className="bgst-tag">X official</em>}</>}
          note="Your private Galer Library is attached to this account, not to a specific sign-in provider."
          // Public profile: it does not exist yet (shared switch `profile`).
          end={COMING_SOON.profile && <SoonControl><Button size={36} disabled>Edit profile</Button></SoonControl>} />
        {!xConnected
          ? <Row hover={false} title="Official username" note="Use your X username as your verified identity"
              end={<Button size={36} variant="primary" disabled={busy} title="Connect with X" aria-label="Connect with X" onClick={() => void m.providerAction("x", true)}>Connect with<Icon name="xlogo" /></Button>} />
          : <Row hover={false} title="Official username" note={`Connected to X as @${account?.providers?.x?.username || account?.username}. BeatGaler keeps this username synced.`}
              end={<Button size={36} disabled={busy} onClick={() => void m.providerAction("x", false)}>Disconnect X</Button>} />}
        {m.open.providers && <FormBlock name="providers">
          <b>Sign-in methods</b>
          <FormNote>Connecting or disconnecting X requires a fresh identity check.</FormNote>
          {account?.has_password ? <>
            <SettingsField type="password" placeholder="Current password for provider changes" value={m.sensitivePassword} onChange={m.setSensitivePassword} autoComplete="current-password" />
            {account.mfa_enabled && identityCode(m.sensitiveMfa, m.setSensitiveMfa)}
          </> : <FormNote>You will confirm with a connected provider.</FormNote>}
        </FormBlock>}
        {formStatus("x")}{formStatus("providers")}
      </List>

      <List>
        <Row hover={false} title="Email" note={account?.email || "No email connected"}
          end={<Button size={36} data-account-open="email" aria-expanded={m.open.email || m.emailChangePending} onClick={() => m.toggle("email")}>Change</Button>} />
        {(m.open.email || m.emailChangePending) && <FormBlock name="email">
          {!m.emailChangePending ? <>
            <FormNote>{account?.email ? "Your current email stays active until you confirm the new address." : "Confirm a new address before using email and password to sign in."}</FormNote>
            <SettingsField type="email" placeholder="New email" value={m.email} onChange={m.setEmail} autoComplete="off" />
            <SettingsField type="email" placeholder="Type new email again" value={m.confirmEmail} onChange={m.setConfirmEmail} autoComplete="off" />
            {account?.has_password ? <>
              <SettingsField type="password" placeholder="Current password to confirm identity" value={m.emailReauthPassword} onChange={m.setEmailReauthPassword} autoComplete="current-password" />
              {account.mfa_enabled && identityCode(m.emailReauthMfa, m.setEmailReauthMfa)}
            </> : <FormNote>You will confirm your identity with {account?.providers?.google?.connected ? "Google" : "X"} before the request starts.</FormNote>}
            <FormActions><Button size={36} variant="primary" disabled={busy || !canChangeCredentials} onClick={() => void m.changeEmail()}>Send confirmation to new email</Button></FormActions>
          </> : <>
            <FormNote>Confirmation was requested for {m.email}. Check that inbox and enter the code.</FormNote>
            <SettingsField placeholder="Email confirmation code" value={m.emailChangeCode} onChange={value => m.setEmailChangeCode(value.trim())} autoComplete="one-time-code" />
            <FormActions>
              <Button size={36} variant="primary" disabled={busy} onClick={() => void m.confirmEmailChange()}>Confirm new email</Button>
              <Button size={36} disabled={busy} onClick={() => void m.resendEmailChange()}>Resend code</Button>
              <Button size={36} disabled={busy} onClick={m.restartEmailChange}>Start over</Button>
            </FormActions>
          </>}
        </FormBlock>}
        {formStatus("email")}

        <Row hover={false} title="Password" note={account?.has_password ? "Change your BeatGaler password." : "A unique verified email and fresh provider confirmation are required before adding password sign-in."}
          end={<Button size={36} data-account-open="password" aria-expanded={m.open.password} onClick={() => m.toggle("password")}>{account && !account.has_password ? "Set" : "Change"}</Button>} />
        {m.open.password && <FormBlock name="password">
          {account?.has_password && <SettingsField type="password" placeholder="Current password" value={m.currentPassword} onChange={m.setCurrentPassword} autoComplete="current-password" />}
          <SettingsField type="password" placeholder="New password" value={m.newPassword} onChange={m.setNewPassword} autoComplete="new-password" />
          <SettingsField type="password" placeholder="Confirm new password" value={m.confirmPassword} onChange={m.setConfirmPassword} autoComplete="new-password" />
          <FormActions><Button size={36} variant="primary" disabled={busy || !canChangeCredentials} onClick={() => void m.changePassword()}>{account?.has_password ? "Change password" : "Set password"}</Button></FormActions>
        </FormBlock>}
        {formStatus("password")}

        <Row hover={false} title="Two-step verification"
          note={m.recoveryCodes ? "Save your recovery codes to finish." : account?.mfa_enabled ? "MFA is enabled." : "Ask for a 6-digit code from an authenticator app when you sign in with your password"}
          end={<Switch label="Two-step verification" checked={!!account?.mfa_enabled || !!m.mfaSecret} onChange={m.switchMfa} />} />
        {m.mfaSecret && <FormBlock name="mfa-setup">
          <FormNote>Add this secret to your authenticator app:</FormNote>
          <code className="bgst-secret">{m.mfaSecret}</code>
          <SettingsField inputMode="numeric" maxLength={6} placeholder="6-digit code" value={m.mfaCode} onChange={value => m.setMfaCode(digits(value))} autoComplete="one-time-code" />
          <FormActions><Button size={36} variant="primary" disabled={busy} onClick={() => void m.confirmMfa()}>Confirm and enable</Button></FormActions>
        </FormBlock>}
        {m.recoveryCodes && <MfaRecoveryCodes codes={m.recoveryCodes} onDone={() => m.setRecoveryCodes(null)} />}
        {account?.mfa_enabled && !m.recoveryCodes && m.showDisableMfaConfirm && <FormBlock name="mfa-disable">
          <FormNote>Confirm disabling MFA with one current authenticator code.</FormNote>
          <SettingsField autoFocus inputMode="numeric" maxLength={6} placeholder="6-digit authenticator code" value={m.mfaCode} onChange={value => m.setMfaCode(digits(value))} autoComplete="one-time-code" />
          <FormActions>
            <Button size={36} variant="confirm" disabled={busy} onClick={() => void m.turnOffMfa()}>Confirm disable</Button>
            <Button size={36} disabled={busy} onClick={() => { m.setMfaCode(""); m.setShowDisableMfaConfirm(false); }}>Cancel</Button>
          </FormActions>
        </FormBlock>}
        {formStatus("mfa")}
      </List>

      <List>
        <Row hover={false}
          title={plans.current ? <>Plan: <span data-testid="account-current-plan">{plans.current.label}</span></> : "Plan"}
          note={plans.current ? planStatus(plans.current, plans.catalog).join(" · ") || undefined : plans.currentLoading ? "Checking access…" : "Account access unavailable."}
          end={<Button size={36} onClick={onViewPlans}>View plans</Button>} />
      </List>

      {account && <AccountSecurityActions account={account} reauth={m.reauthIdentity} />}

      {m.statusForm === null && <FormStatus message={m.message} />}
      {generalErrors.map(text => <FormStatus key={text} error={text} />)}
      <div className="bgst-foot"><Button icon="out" disabled={busy} onClick={onLogOut}>Log out</Button></div>
    </Pane>
  );
}
