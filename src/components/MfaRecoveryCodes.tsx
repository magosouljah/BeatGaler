import React, { useState } from "react";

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
export default function MfaRecoveryCodes({ codes, onDone, buttonStyle }: {
  codes: string[];
  onDone: () => void;
  buttonStyle: React.CSSProperties;
}) {
  const [saved, setSaved] = useState(false);
  const [copyStatus, setCopyStatus] = useState<string | null>(null);
  const text = `BeatGaler recovery codes\nEach code works once. Keep them somewhere safe.\n\n${codes.join("\n")}\n`;
  const copy = async () => {
    try { await navigator.clipboard.writeText(codes.join("\n")); setCopyStatus("Copied."); }
    catch { setCopyStatus("Copy failed. Select the codes and copy them manually."); }
  };
  const download = () => downloadTextFile("beatgaler-recovery-codes.txt", text, "text/plain");
  return <div data-testid="mfa-recovery-codes" style={{ marginTop: 14, padding: 14, borderRadius: 9, background: "#181818", border: "1px solid #242424" }}>
    <div style={{ color: "#aaa", fontSize: 11, fontWeight: 600 }}>Save your recovery codes</div>
    <div style={{ color: "#c98787", fontSize: 11, marginTop: 6, lineHeight: 1.5 }}>These codes will not be shown again. Each one signs you in once if you lose your authenticator app.</div>
    <ol style={{ margin: "10px 0 0", padding: "9px 9px 9px 30px", borderRadius: 6, background: "#0d0d0d", color: "#eee", fontFamily: "monospace", fontSize: 12, lineHeight: 1.7, userSelect: "text" }}>
      {codes.map(code => <li key={code}>{code}</li>)}
    </ol>
    <div style={{ display: "flex", gap: 8, marginTop: 9 }}>
      <button onClick={() => void copy()} style={buttonStyle}>Copy</button>
      <button onClick={download} style={buttonStyle}>Download .txt</button>
    </div>
    {copyStatus && <div style={{ color: "#777", fontSize: 10, marginTop: 6 }}>{copyStatus}</div>}
    <label style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 12, color: "#aaa", fontSize: 11, cursor: "pointer" }}>
      <input type="checkbox" checked={saved} onChange={e => setSaved(e.target.checked)}/>I have saved these codes
    </label>
    <button disabled={!saved} onClick={onDone} style={{ ...buttonStyle, marginTop: 9, cursor: saved ? "pointer" : "default", opacity: saved ? 1 : 0.5 }}>Done</button>
  </div>;
}
