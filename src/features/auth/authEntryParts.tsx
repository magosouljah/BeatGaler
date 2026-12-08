// Pieces of the entry object (log in, create account and the other steps of the gate), made of the design system's parts.
import type { ComponentProps, ReactNode } from "react";
import { Button, Field } from "../../design-system/components";

/** The system's pill field, 48px high, with the label and hint a sign-in form needs. `end` sits at the end of the pill (the arrow that continues). */
export function AuthField({ id, label, hint, end, placeholder = label, ...field }: Omit<ComponentProps<typeof Field>, "children" | "pill"> & { id: string; hint?: string; end?: ReactNode }) {
  return (
    <div className="bg-auth-field">
      <label className="bg-auth-label" htmlFor={id}>{label}</label>
      <Field pill id={id} label={label} placeholder={placeholder} aria-describedby={hint ? `${id}-hint` : undefined} {...field}>{end}</Field>
      {hint && <small id={`${id}-hint`}>{hint}</small>}
    </div>
  );
}

/** The system's Button as the form's submit. While the request is running it cannot be pressed again and shows it. */
export function SubmitButton({ busy = false, children, ...rest }: ComponentProps<typeof Button> & { busy?: boolean }) {
  const state = { ...rest, type: "submit" as const, disabled: busy || rest.disabled, "aria-busy": busy || undefined };
  // No children at all keeps a button that only shows a symbol round.
  return children === undefined ? <Button {...state} /> : <Button {...state}>{busy && <AuthSpinner />}{children}</Button>;
}

export const AuthSpinner = ({ label }: { label?: string }) => <i className="bg-auth-spin" role={label ? "status" : undefined} aria-label={label} aria-hidden={label ? undefined : true} />;

/** One short message of the gate: what happened (notice) or what went wrong (error, announced at once). */
export function AuthNote({ tone, children }: { tone: "notice" | "error"; children: ReactNode }) {
  return <p className="bg-auth-note" data-tone={tone} role={tone === "error" ? "alert" : undefined} aria-live={tone === "error" ? "assertive" : undefined}>{children}</p>;
}
