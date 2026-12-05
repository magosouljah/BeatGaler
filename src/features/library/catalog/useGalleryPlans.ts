// Ajustes y planes del AppShell: la pantalla de planes es la sección «Plan» de Settings; también la abren el límite de beats, el bloqueo de
// PROJECT y la vuelta del pago.
import { useCallback, useEffect, useRef, useState } from "react";
import type { PlansEntry, PlansSource } from "../../billing/checkout";
import { usePlans } from "../../billing/usePlans";
import { track } from "../../analytics/analytics";

export function useGalleryPlans(accountId: string) {
  const plans = usePlans(accountId);
  const [entry, setEntry] = useState<{ plans?: PlansEntry } | null>(plans.returnEntry && { plans: plans.returnEntry });
  const setShowSettings = useCallback((show: boolean) => setEntry(show ? {} : null), []);
  const openPlans = useCallback((source: PlansSource) => setEntry({ plans: { source } }), []);
  // Qué reintentar cuando vuelve a haber sitio; lo fija quien importa.
  const retryBlocked = useRef<() => void>(() => {});
  // Vuelve a haber sitio (plan de pago confirmado o papelera vacía): la pantalla de planes que se abrió sola se cierra y el beat rechazado se guarda.
  const onCapacityChanged = useCallback(() => {
    setEntry((current) => current?.plans && ["beat_limit", "project_locked"].includes(current.plans.source) ? null : current);
    retryBlocked.current();
  }, []);
  useEffect(() => { if (plans.payment === "active") onCapacityChanged(); }, [plans.payment, onCapacityChanged]);
  /** El plan se comprueba antes de subir nada. Si aún no se conoce, decide el servidor. */
  const requireProjectUpload = (project: unknown) => {
    if (!project || !plans.current || plans.current.entitlements.upload_project) return;
    openPlans("project_locked");
    throw new Error("PROJECT uploads aren't included in your plan.");
  };
  // Lo que la importación cuenta: un beat guardado, o que el plan no admite más.
  const importEvents = { onImported: () => track("beat_added"), onBeatLimit: () => { track("beat_limit_reached"); openPlans("beat_limit"); } };
  return { plans, entry, importEvents, setShowSettings, openPlans, onCapacityChanged, retryBlocked, requireProjectUpload };
}
