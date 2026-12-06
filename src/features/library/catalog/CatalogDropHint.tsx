// The notice shown while a file is dragged over the gallery, away from any beat: dropping it there adds a new beat.

export function CatalogDropHint({ bottom, onBeats }: { bottom: number; /** Whether dropping on a beat does something too. */ onBeats: boolean }) {
  return (
    <div data-testid="catalog-drop-overlay" aria-hidden style={{ position: "fixed", left: "50%", bottom, transform: "translateX(-50%)", zIndex: 10000, pointerEvents: "none", width: "min(620px, calc(100vw - 48px))" }}>
      <div style={{ padding: "13px 18px", borderRadius: 12, border: "2px dashed #f5a623", background: "rgba(17,17,17,0.94)", textAlign: "center", boxShadow: "0 10px 32px rgba(0,0,0,0.42)" }}>
        <div style={{ fontSize: 13, color: "#eee", fontWeight: 600 }}>Drop here to add it as a new beat</div>
        {onBeats && <div style={{ fontSize: 10, color: "#777", marginTop: 4, lineHeight: 1.45 }}>Or drop it on a beat to add it to that beat.</div>}
      </div>
    </div>
  );
}
