// Sistema común de avisos flotantes: superpuestos (position: fixed), nunca ocupan espacio en el layout ni mueven márgenes, scroll o posición de la Gallery.
//  - Éxito: desaparece solo (4 s). Información: 6 s. Error: permanece (30 s o hasta cerrarlo). Progreso: permanece hasta que lo reemplaza el resultado.
//  - Aspecto liquid-glass (CSS: desenfoque y saturación del contenido posterior, borde y brillo superior). Accesible: role=status/alert + aria-live.
import { useEffect, useRef } from "react";
import type { Notice, NoticeTone } from "../lib/notice";
import "./floatingNotice.css";

export const NOTICE_DURATION_MS: Record<NoticeTone, number | null> = { success: 4000, info: 6000, error: 30000, progress: null };

export function FloatingNotice({ notice, onDismiss, lifted = false }: { notice: Notice | null; onDismiss: () => void; /** Hay Playbar: el aviso sube para no taparla. */ lifted?: boolean }) {
  const dismissRef = useRef(onDismiss); dismissRef.current = onDismiss;
  const tone = notice?.tone ?? null;
  const text = notice?.text ?? null;
  useEffect(() => {
    const ms = tone === null ? null : NOTICE_DURATION_MS[tone];
    if (ms === null) return;
    const t = window.setTimeout(() => dismissRef.current(), ms);
    return () => window.clearTimeout(t);
  }, [tone, text]);
  if (!notice) return null;
  return (
    <div className={"bg-floating-notices" + (lifted ? " is-lifted" : "")} data-testid="floating-notices">
      <p className={"bg-catalog-notice bg-floating-notice is-" + notice.tone} role={notice.tone === "error" ? "alert" : "status"} aria-live={notice.tone === "error" ? "assertive" : "polite"} data-notice-tone={notice.tone}>
        <span className="bg-floating-notice-dot" aria-hidden="true" />
        <span className="bg-floating-notice-text">{notice.text}</span>
        <button type="button" className="bg-floating-notice-close" aria-label="Dismiss notice" onClick={onDismiss}>×</button>
      </p>
    </div>
  );
}
