import { useState } from "react";
import { Button } from "../design-system/components";

// Saves text as a file through a temporary link (nothing is kept after the click).
export function downloadTextFile(name: string, text: string, type: string): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement("a");
  link.href = url; link.download = name;
  document.body.appendChild(link); link.click(); link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

// One-time view of the MFA recovery codes. The codes live only in the parent's React state:
// never in storage or logs, and the parent drops them when onDone runs.
export default function MfaRecoveryCodes({ codes, onDone }: { codes: string[]; onDone: () => void }) {
  const [saved, setSaved] = useState(false);
  const [copyStatus, setCopyStatus] = useState<string | null>(null);
  const text = `BeatGaler recovery codes\nEach code works once. Keep them somewhere safe.\n\n${codes.join("\n")}\n`;
  const copy = async () => {
    try { await navigator.clipboard.writeText(codes.join("\n")); setCopyStatus("Copied."); }
    catch { setCopyStatus("Copy failed. Select the codes and copy them manually."); }
  };
  const download = () => downloadTextFile("beatgaler-recovery-codes.txt", text, "text/plain");
  return (
    <div className="bgst-form bgst-codes" data-testid="mfa-recovery-codes">
      <b>Save your recovery codes</b>
      <p className="bgst-form-note" data-tone="warn">These codes will not be shown again. Each one signs you in once if you lose your authenticator app.</p>
      <ol>{codes.map(code => <li key={code}>{code}</li>)}</ol>
      <div className="bgst-form-actions">
        <Button size={36} onClick={() => void copy()}>Copy</Button>
        <Button size={36} onClick={download}>Download .txt</Button>
      </div>
      {copyStatus && <p className="bgst-form-note">{copyStatus}</p>}
      <label className="bgst-check"><input type="checkbox" checked={saved} onChange={e => setSaved(e.target.checked)}/>I have saved these codes</label>
      <div className="bgst-form-actions"><Button size={36} variant="primary" disabled={!saved} onClick={onDone}>Done</Button></div>
    </div>
  );
}
