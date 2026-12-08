// Small pieces shared by the panes of Settings. Looks come from the design system (system.css) and settings-panel.css.
import type { ReactNode } from "react";
import { sanitizeUserVisibleText } from "../lib/userVisibleError";
import { Soon } from "../features/library/shell/comingSoon";

/* Things the approved Settings shows that the product does not have yet. One switch per feature; `profile` lives in the
   shared table (shell/comingSoon.tsx). To turn one on, set it to false and wire its control where it is rendered. */
export const SETTINGS_SOON = {
  yearlyBilling: true,   // Plan: Monthly / Yearly
  trashDeleteOne: true,  // Trash: delete one beat forever (today only the whole Trash can be emptied)
};

/** A control of a feature that is still off: drawn in its place, with the "Coming soon" note under the pointer. */
export const SoonControl = ({ children, className }: { children: ReactNode; className?: string }) =>
  <span className={className ? `bgst-soon ${className}` : "bgst-soon"}><Soon>{children}</Soon></span>;

/** The system's sunk field with what an account form needs (password, one-time codes). */
export function SettingsField({ value, onChange, placeholder, type, autoComplete, inputMode, maxLength, autoFocus }: {
  value: string; onChange: (value: string) => void; placeholder: string; type?: "text" | "password" | "email";
  autoComplete?: string; inputMode?: "numeric"; maxLength?: number; autoFocus?: boolean;
}) {
  return (
    <label className="bg-field">
      <input type={type ?? "text"} value={value} placeholder={placeholder} aria-label={placeholder} autoComplete={autoComplete}
        inputMode={inputMode} maxLength={maxLength} autoFocus={autoFocus} onChange={(event) => onChange(event.target.value)} />
    </label>
  );
}

/** What a form answered, next to the form that asked. */
export function FormStatus({ form, message, error }: { form?: string; message?: string | null; error?: string | null }) {
  if (!message && !error) return null;
  return (
    <div className="bgst-status" data-account-status={form}>
      {message && <div role="status" data-tone="ok">{message}</div>}
      {error && <div role="alert" data-tone="error">{sanitizeUserVisibleText(error)}</div>}
    </div>
  );
}

/** A form that opens under its row, inside the same list. */
export const FormBlock = ({ name, children }: { name: string; children: ReactNode }) => <div className="bgst-form" data-account-form={name}>{children}</div>;
export const FormNote = ({ children }: { children: ReactNode }) => <p className="bgst-form-note">{children}</p>;
export const FormActions = ({ children }: { children: ReactNode }) => <div className="bgst-form-actions">{children}</div>;
export const PaneLabel = ({ children }: { children: ReactNode }) => <h3 className="bgst-label">{children}</h3>;

/** One pane of Settings: its heading (with an optional control at the end) over what scrolls. */
export function Pane({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <div className="bgst-pane">
      <header><h2>{title}</h2>{action}</header>
      <div className="bgst-body">{children}</div>
    </div>
  );
}
