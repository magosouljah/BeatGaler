// Small pieces shared by the panes of Settings. Looks come from the design system (system.css) and settings-panel.css.
import type { ComponentProps, ReactNode } from "react";
import { sanitizeUserVisibleText } from "../lib/userVisibleError";
import { Field } from "../design-system/components";
import { Soon } from "../features/comingSoon";

/** A control of a feature that is still off: drawn in its place, with the "Coming soon" note under the pointer. */
export const SoonControl = ({ children, className }: { children: ReactNode; className?: string }) =>
  <span className={className ? `bgst-soon ${className}` : "bgst-soon"}><Soon>{children}</Soon></span>;

/** The system's sunk field with what an account form needs (password, one-time codes). */
export const SettingsField = ({ placeholder, type = "text", ...field }: Omit<ComponentProps<typeof Field>, "label" | "placeholder"> & { placeholder: string }) =>
  <Field label={placeholder} placeholder={placeholder} type={type} {...field} />;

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
