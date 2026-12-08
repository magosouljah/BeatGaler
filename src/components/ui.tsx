import React, { useLayoutEffect, useRef, useState } from "react";
import { drawProceduralBeatBackground } from "../lib/proceduralBeatBackground";

// ── Icons ────────────────────────────────────────────────────
export function PlayIcon({ size = 13, color = "#000" }: { size?: number; color?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none">
      <path d="M4 2.5L13.5 8L4 13.5V2.5Z" fill={color} />
    </svg>
  );
}
export function PauseIcon({ size = 13, color = "#000" }: { size?: number; color?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none">
      <rect x="3" y="2" width="3.5" height="12" rx="1.2" fill={color} />
      <rect x="9.5" y="2" width="3.5" height="12" rx="1.2" fill={color} />
    </svg>
  );
}
export function SearchIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 20 20" fill="none">
      <circle cx="9" cy="9" r="6" stroke="currentColor" strokeWidth="1.8" />
      <path d="M14 14L18 18" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );
}
export function FolderIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill="none">
      <path d="M2 6a2 2 0 012-2h3.17a2 2 0 011.42.59L9.41 5.41A2 2 0 0010.83 6H16a2 2 0 012 2v7a2 2 0 01-2 2H4a2 2 0 01-2-2V6z" stroke="currentColor" strokeWidth="1.6" />
    </svg>
  );
}
export function PlusIcon({ size = 11 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 11 11" fill="none">
      <path d="M5.5 1v9M1 5.5h9" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
    </svg>
  );
}
export function RevealIcon({ size = 13 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none">
      <path d="M2 8a6 6 0 1112 0A6 6 0 012 8z" stroke="currentColor" strokeWidth="1.4" />
      <path d="M8 5.5v5M5.5 8h5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

// ── Pulsing bars (now playing indicator) ────────────────────
export function PulsingBars({ color = "#fff" }: { color?: string }) {
  return (
    <div style={{ display: "flex", gap: 2, alignItems: "flex-end", height: 14 }}>
      {[1, 2, 3, 4].map((i) => (
        <div
          key={i}
          style={{
            width: 2.5, borderRadius: 2, background: color,
            height: "100%", transformOrigin: "bottom",
            animation: `pgb${i} 0.8s ease-in-out infinite alternate`,
            animationDelay: `${i * 0.1}s`,
          }}
        />
      ))}
    </div>
  );
}

// ── Stars ────────────────────────────────────────────────────
export function Stars({
  n, onChange,
}: {
  n: number;
  onChange?: (v: number) => void;
}) {
  const [hov, setHov] = useState<number | null>(null);
  return (
    <div style={{ display: "flex", gap: 1 }}>
      {[1, 2, 3, 4, 5].map((i) => (
        <span
          key={i}
          onClick={onChange ? () => onChange(i) : undefined}
          onMouseEnter={() => onChange && setHov(i)}
          onMouseLeave={() => onChange && setHov(null)}
          style={{
            fontSize: 13, cursor: onChange ? "pointer" : "default",
            // E83: las cinco siempre visibles; vacías en contorno (☆) con el contraste de la BeatCard (antes #252525, casi invisibles sobre el panel).
            color: i <= (hov ?? n) ? "#f59e0b" : "#6e6e6e",
            transition: "color 0.1s",
          }}
          data-star-filled={i <= (hov ?? n) ? "true" : "false"}
        >{i <= (hov ?? n) ? "★" : "☆"}</span>
      ))}
    </div>
  );
}

// ── Artwork ──────────────────────────────────────────────────
// Fondo procedural de un beat SIN portada, dibujado directamente en un <canvas> (mismas operaciones y píxeles que la imagen PNG de antes):
// codificar el PNG de forma síncrona costaba ~5 ms por tarjeta en el arranque de la Gallery (E80). Sin contexto 2D → degradado, como antes.
function ProceduralCanvas({ beatId, label, onUnavailable }: { beatId: string; label?: string; onUnavailable: () => void }) {
  const ref = useRef<HTMLCanvasElement | null>(null);
  useLayoutEffect(() => { const c = ref.current; if (c && !drawProceduralBeatBackground(c, beatId)) onUnavailable(); }, [beatId]); // eslint-disable-line react-hooks/exhaustive-deps
  return <canvas ref={ref} {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })} style={{ position: "absolute", inset: 0, width: "100%", height: "100%", display: "block" }} />;
}

export function Artwork({
  beat, size = 160, playing, gallery = false,
}: {
  beat: { name: string; image_base64: string | null; image_preview_base64?: string | null; artwork_pending?: boolean; color: string; color2: string; id: string };
  size?: number;
  playing?: boolean;
  gallery?: boolean;
}) {
  const artworkSrc = beat.image_preview_base64 || beat.image_base64;
  // Portada que aún se carga (catálogo): mismo fondo que una portada cuyo <img> todavía no se decodificó. El fondo procedural es el diseño
  // de los beats SIN portada; antes se generaba también aquí y parpadeaba justo antes de la portada real (E80).
  const pending = !artworkSrc && beat.artwork_pending === true;
  const [proceduralUnavailable, setProceduralUnavailable] = useState<string | null>(null);
  const procedural = !artworkSrc && !pending && proceduralUnavailable !== beat.id;
  const initials = beat.name.split(" ").map((w) => w[0]).join("").slice(0, 2).toUpperCase();
  return (
    <div style={{
      width: size, height: size, borderRadius: 10, flexShrink: 0,
      position: "relative", overflow: "hidden",
      backgroundColor: artworkSrc || pending ? "#000" : "#0c0c0c",
      backgroundImage: artworkSrc || pending || procedural ? undefined : `linear-gradient(135deg, ${beat.color}, ${beat.color2})`,
      backgroundSize: "cover",
      backgroundPosition: "center",
      boxShadow: playing ? "0 0 0 2px rgba(255,255,255,0.15)" : "none",
      transition: "box-shadow 0.2s",
    }} data-artwork-pending={pending ? "true" : undefined}>
      {procedural && <ProceduralCanvas beatId={beat.id} label={gallery ? beat.name : undefined} onUnavailable={() => setProceduralUnavailable(beat.id)} />}
      {artworkSrc ? (
        <img src={artworkSrc} style={{ width: "100%", height: "100%", objectFit: "cover" }} alt={beat.name} />
      ) : pending || (gallery && procedural) ? null : (
        <span style={{
          position: "absolute", bottom: 8, left: 10,
          fontWeight: 300, fontSize: 11,
          color: "rgba(255,255,255,0.28)", letterSpacing: 1,
          textShadow: "0 1px 4px rgba(0,0,0,0.45)",
        }}>{initials}</span>
      )}
      {playing && (
        <div style={{
          position: "absolute", inset: 0,
          display: "flex", alignItems: "center", justifyContent: "center",
          background: "rgba(0,0,0,0.45)",
        }}>
          <PulsingBars color="#fff" />
        </div>
      )}
    </div>
  );
}
