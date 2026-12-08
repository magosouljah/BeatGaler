// Pantalla de planes (plan de lanzamiento comercial, O1-5 a O1-7): la única de la aplicación. Vive en la sección «Plan» de Settings y a ella llegan
// el menú de perfil, el límite de beats, el bloqueo de PROJECT y la vuelta del pago.
import React, { useEffect } from "react";
import { Button, Icon, List, Row, Segmented } from "../../design-system/components";
import { Pane, SoonControl } from "../../components/settingsParts";
import { COMING_SOON } from "../comingSoon";
import { track } from "../analytics/analytics";
import { planFeatures, planIsBest, planLine, planPrice, planPriceParts, planStatus } from "./billingPresentation";
import type { PlansEntry } from "./checkout";
import type { Plans } from "./usePlans";

interface Props {
  plans: Plans;
  entry: PlansEntry;
  /** Why the plans were opened without asking for them (beat limit, PROJECT locked…): shown above the plans. */
  reason?: React.ReactNode;
}

export default function PlansView({ plans, entry, reason }: Props) {
  const { current, currentLoading, currentError, catalog, catalogLoading, catalogError, portalAvailable, portalBusy, buying, payment, error } = plans;
  useEffect(() => { track("plans_viewed", { source: entry.source }); }, []);
  const notice = (text: string, action?: React.ReactNode) => <div role="status" className="bgst-notice"><span>{text}</span>{action}</div>;
  const subscriber = current?.initial_checkout_allowed === false;
  const manage = subscriber && portalAvailable && !currentError;
  const currentNote = current && !currentError ? [
    ...planStatus(current, catalog),
    current.quotas.max_beats === null ? "Unlimited beats" : `Up to ${current.quotas.max_beats} beats`,
    current.entitlements.upload_project ? "PROJECT uploads available" : "New PROJECT uploads unavailable",
  ] : [];

  return (
    <Pane title="Make more room for your music"
      // Yearly billing: only monthly prices exist today. When it exists, this control chooses the interval the cards show.
      action={COMING_SOON.yearlyBilling && <SoonControl><Segmented size={36} label="Billing" options={["Monthly", "Yearly"]} value="Monthly" onChange={() => {}} /></SoonControl>}>
      {payment === "confirming" && notice("Payment received. Confirming your plan…")}
      {payment === "active" && current && notice(`${current.label} is active.`)}
      {payment === "delayed" && notice("Your payment is still being confirmed. Your plan updates as soon as it is.",
        <Button size={36} onClick={() => void plans.confirmPayment()}>Refresh status</Button>)}
      {entry.billingReturn === "portal" && notice("Subscriber management returned. Checking your access with the server; changes may still be processing.",
        <Button size={36} onClick={() => { void plans.refreshCurrent(); void plans.refreshPortal(); }}>Refresh status</Button>)}
      {reason}

      {catalog.some(plan => plan.id !== "free") && <div className="bgst-plans">
        {catalog.filter(plan => plan.id !== "free").map(plan => {
          const isCurrent = current?.effective_plan_id === plan.id;
          const best = planIsBest(plan);
          const line = planLine(plan);
          const price = planPriceParts(plan);
          const canCheckout = !currentLoading && !currentError && current?.initial_checkout_allowed === true && plan.checkout_available === true && !!plan.price?.offer_id;
          const idle = isCurrent || buying !== null || payment === "confirming" || !canCheckout;
          return (
            <div key={plan.id} className="bgst-plan bg-dark" data-plan={plan.id} data-best={best ? "" : undefined}>
              {best && <div className="bgst-plan-light" aria-hidden="true"><i /><i /><i /></div>}
              <b>{plan.label}</b>{line && <span>{line}</span>}
              {price && <div className="bgst-price"><b>{price.currency && <small>{price.currency} </small>}{price.amount}</b>{price.per && <small>{" "}{price.per}</small>}</div>}
              <ul>{planFeatures(plan).map(feature => <li key={feature}><Icon name="check" />{feature}</li>)}</ul>
              <Button size={48} variant={best ? "primary" : "normal"} disabled={idle} onClick={() => void plans.buy(plan)}>
                {isCurrent ? "Current plan" : buying === plan.id ? "Opening…" : subscriber ? "Subscription changes unavailable in Web" : !canCheckout ? "Checkout unavailable" : `Get ${plan.label}`}
              </Button>
            </div>
          );
        })}
      </div>}

      {catalog.length === 0 && <div role={catalogError ? "alert" : undefined} className="bgst-notice">
        <span>{catalogLoading ? "Loading plans…" : "Plan catalog unavailable. Prices and checkout cannot be shown."}</span>
        {catalogError && <Button size={36} onClick={() => void plans.refreshCatalog()}>Retry</Button>}
      </div>}

      <List>
        <Row hover={false}
          title={<>Your plan: <span data-testid="settings-current-plan">{current?.label || (currentLoading ? "Checking access…" : "Plan unavailable")}</span></>}
          note={currentError ? <span role="alert">Current plan is unavailable. Retry to check your access.</span> : currentNote.length ? currentNote.join(" · ") : undefined}
          end={currentError ? <Button size={36} onClick={() => void plans.refreshCurrent()}>Retry</Button>
            : manage ? <Button size={36} disabled={portalBusy} onClick={() => void plans.openPortal()}>{portalBusy ? "Opening…" : "Manage subscription"}</Button> : undefined} />
        {catalog.filter(plan => plan.id === "free" && current?.effective_plan_id !== plan.id).map(plan =>
          <Row key={plan.id} hover={false} title={plan.label} note={planFeatures(plan).join(" · ")} meta={planPrice(plan) ?? undefined} />)}
      </List>

      <p className="bgst-small">
        {manage && <>Manage your existing subscription in Polar. Any plan or cancellation change appears here after the server confirms it.<br /></>}
        {subscriber && portalAvailable === false && <>Subscriber management is currently unavailable. Your current and scheduled access is shown above.<br /></>}
        Paid plans use secure checkout. Access changes after payment confirmation.<br />
        Changing to a lower plan does not delete existing beats or PROJECT files. Existing PROJECT files remain available to read and download. If your library exceeds the new beat limit, new beat creation pauses until you are below that limit.
      </p>

      {error && <div role="alert" className="bgst-notice" data-tone="error">{error}</div>}
    </Pane>
  );
}
