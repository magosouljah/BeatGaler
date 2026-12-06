import type { ComponentProps } from "react";
import SettingsPanel from "../../src/components/SettingsPanel";
import { usePlans } from "../../src/features/billing/usePlans";

/** Settings como lo monta la galería: con el estado de planes de la cuenta y, si la visita vuelve de Polar, abierto en los planes. */
export function SettingsHost(props: Omit<ComponentProps<typeof SettingsPanel>, "plans">) {
  const plans = usePlans("user");
  return <SettingsPanel {...props} plans={plans} plansEntry={props.plansEntry ?? plans.returnEntry ?? undefined}/>;
}
