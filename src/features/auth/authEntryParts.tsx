// Pieces of the entry object (log in, create account and the other steps of the gate), made of the design system's parts.
import type { ComponentProps, InputHTMLAttributes, ReactNode } from "react";
import { Button } from "../../design-system/components";

type AuthFieldProps = Omit<InputHTMLAttributes<HTMLInputElement>, "className" | "id"> & {
  id: string;
  /** Read to assistive technology and shown as the placeholder, unless one is given. */
  label: string;
  hint?: string;
  /** What sits at the end of the pill (the arrow that continues). */
  end?: ReactNode;
};

/** A pill field of the system, 48px high, with what a sign-in form needs (id, type, autocomplete, validation). */
export function AuthField({ id, label, hint, end, ...input }: AuthFieldProps) {
  return (
    <div className="bg-auth-field">
      <label className="bg-auth-label" htmlFor={id}>{label}</label>
      <div className="bg-field" data-pill="">
        <input id={id} placeholder={label} aria-describedby={hint ? `${id}-hint` : undefined} {...input} />
        {end}
      </div>
      {hint && <small id={`${id}-hint`}>{hint}</small>}
    </div>
  );
}

// The system's Button is always `type="button"`; a form needs one that submits (Enter in a field, password managers).
const SUBMIT = { type: "submit" } as object;
/** The system's Button as the form's submit. While the request is running it cannot be pressed again and shows it. */
export function SubmitButton({ busy = false, children, ...rest }: ComponentProps<typeof Button> & { busy?: boolean }) {
  const state = { ...rest, ...SUBMIT, disabled: busy || rest.disabled, "aria-busy": busy || undefined };
  // No children at all keeps a button that only shows a symbol round.
  return children === undefined ? <Button {...state} /> : <Button {...state}>{busy && <AuthSpinner />}{children}</Button>;
}

export const AuthSpinner = ({ label }: { label?: string }) => <i className="bg-auth-spin" role={label ? "status" : undefined} aria-label={label} aria-hidden={label ? undefined : true} />;

/** One short message of the gate: what happened (notice) or what went wrong (error, announced at once). */
export function AuthNote({ tone, children }: { tone: "notice" | "error"; children: ReactNode }) {
  return <p className="bg-auth-note" data-tone={tone} role={tone === "error" ? "alert" : undefined} aria-live={tone === "error" ? "assertive" : undefined}>{children}</p>;
}
