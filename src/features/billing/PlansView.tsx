// Pantalla de planes (plan de lanzamiento comercial, O1-5 a O1-7): la única de la aplicación. Vive en la sección «Plan» de Settings y a ella llegan
// el menú de perfil, el límite de beats, el bloqueo de PROJECT y la vuelta del pago.
import React, { useEffect } from "react";
import { track } from "../analytics/analytics";
import { planFeatures, planPrice, planStatus } from "./billingPresentation";
import type { PlansEntry } from "./checkout";
import type { Plans } from "./usePlans";

interface Props {
  plans: Plans;
  entry: PlansEntry;
  buttonStyle: React.CSSProperties;
}

export default function PlansView({ plans, entry, buttonStyle }: Props) {
  const { current, currentLoading, currentError, catalog, catalogLoading, catalogError, portalAvailable, portalBusy, buying, payment, error } = plans;
  useEffect(() => { track("plans_viewed", { source: entry.source }); }, []);
  const notice = (text: string, action?: React.ReactNode) => <div role="status" style={{ marginBottom: 14, padding: 12, border: "1px solid #30302a", borderRadius: 9, color: "#bcbcae", fontSize: 11 }}>{text}{action}</div>;

  return <>
    {payment === "confirming" && notice("Payment received. Confirming your plan…")}
    {payment === "active" && current && notice(`${current.label} is active.`)}
    {payment === "delayed" && notice("Your payment is still being confirmed. Your plan updates as soon as it is.",
      <button onClick={() => void plans.confirmPayment()} style={{ ...buttonStyle, marginLeft: 8 }}>Refresh status</button>)}
    {entry.billingReturn === "portal" && notice("Subscriber management returned. Checking your access with the server; changes may still be processing.",
      <button onClick={() => { void plans.refreshCurrent(); void plans.refreshPortal(); }} style={{ ...buttonStyle, marginLeft: 8 }}>Refresh status</button>)}

    <div style={{ marginBottom: 22, padding: "18px 20px", border: "1px solid #252525", borderRadius: 13, background: "#151515", display: "flex", justifyContent: "space-between", alignItems: "center", gap: 18 }}>
      <div>
        <div style={{ fontSize: 10, color: "#606060", letterSpacing: .7 }}>CURRENT PLAN</div>
        <div data-testid="settings-current-plan" style={{ marginTop: 6, fontSize: 22, color: "#f0f0f0", fontWeight: 700 }}>{current?.label || (currentLoading ? "Checking access…" : "Plan unavailable")}</div>
        {current && planStatus(current, catalog).map(line => <div key={line} style={{ marginTop: 5, color: "#999", fontSize: 11 }}>{line}</div>)}
        {currentError && <div role="alert" style={{ marginTop: 8, color: "#d69a9a", fontSize: 11 }}>Current plan is unavailable. Retry to check your access. <button onClick={() => void plans.refreshCurrent()} style={buttonStyle}>Retry</button></div>}
      </div>
      <div style={{ textAlign: "right", color: "#555", fontSize: 10, lineHeight: 1.55 }}>
        {current && !currentError && <>{current.quotas.max_beats === null ? "Unlimited beats" : `Up to ${current.quotas.max_beats} beats`}<br/>
        {current.entitlements.upload_project ? "PROJECT uploads available" : "New PROJECT uploads unavailable"}</>}
      </div>
    </div>

    {current?.initial_checkout_allowed === false && portalAvailable && !currentError && <div style={{ marginBottom: 18, padding: "14px 16px", border: "1px solid #30302a", borderRadius: 10, color: "#aaa", fontSize: 11 }}>
      Manage your existing subscription in Polar. Any plan or cancellation change appears here after the server confirms it.
      <button disabled={portalBusy} onClick={() => void plans.openPortal()} style={{ ...buttonStyle, marginLeft: 12 }}>{portalBusy ? "Opening…" : "Manage subscription"}</button>
    </div>}

    <div style={{ margin: "0 0 12px" }}>
      <div style={{ fontSize: 16, fontWeight: 700, color: "#e8e8e8" }}>All plans</div>
      <div style={{ marginTop: 3, fontSize: 10, color: "#777" }}>Paid plans use secure checkout. Access changes after payment confirmation.</div>
    </div>

    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))", gap: 10, alignItems: "stretch" }}>
      {catalog.map(plan => {
        const isCurrent = current?.effective_plan_id === plan.id;
        const featured = plan.id === "paid_entry";
        const canCheckout = !currentLoading && !currentError && current?.initial_checkout_allowed === true && plan.id !== "free" && plan.checkout_available === true && !!plan.price?.offer_id;
        const idle = isCurrent || buying !== null || payment === "confirming" || !canCheckout;
        return <div key={plan.id} style={{ position: "relative", minHeight: 310, padding: "17px 16px 15px", borderRadius: 13, border: featured ? "1px solid #5a5a5a" : "1px solid #262626", background: featured ? "#181818" : "#141414", boxShadow: featured ? "0 0 0 1px #1e1e1e inset" : "none", display: "flex", flexDirection: "column" }}>
          {featured && <div style={{ position: "absolute", top: 13, right: 13, fontSize: 8, fontWeight: 700, letterSpacing: .55, color: "#cfcfcf", background: "#292929", borderRadius: 999, padding: "4px 7px" }}>POPULAR</div>}
          <div style={{ paddingRight: featured ? 58 : 0, fontSize: 15, color: "#eee", fontWeight: 700 }}>{plan.label}</div>
          {planPrice(plan) && <div style={{ marginTop: 5, color: "#cfcfcf", fontSize: 12, fontWeight: 600 }}>{planPrice(plan)}</div>}
          <div style={{ marginTop: 5, minHeight: 27, fontSize: 9.5, color: "#5c5c5c", lineHeight: 1.45 }}>{isCurrent ? "Your current access" : ""}</div>
          <button disabled={idle} onClick={() => void plans.buy(plan)} style={{ marginTop: 13, width: "100%", height: 34, borderRadius: 8, border: isCurrent ? "1px solid #282828" : featured ? "1px solid #e6e6e6" : "1px solid #353535", background: isCurrent ? "#171717" : featured ? "#ececec" : "#1d1d1d", color: isCurrent ? "#595959" : featured ? "#111" : "#d0d0d0", cursor: idle ? "default" : "pointer", fontSize: 10.5, fontWeight: 700 }}>
            {isCurrent ? "Current plan" : buying === plan.id ? "Opening…" : plan.id === "free" ? "Free plan" : current?.initial_checkout_allowed === false ? "Subscription changes unavailable in Web" : !canCheckout ? "Checkout unavailable" : "Choose plan"}
          </button>
          <div style={{ height: 1, background: "#222", margin: "15px 0 11px" }}/>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {planFeatures(plan).map(feature => <div key={feature} style={{ display: "flex", alignItems: "flex-start", gap: 7, color: "#929292", fontSize: 9.5, lineHeight: 1.35 }}><span style={{ color: "#6f6f6f", lineHeight: 1 }}>•</span><span>{feature}</span></div>)}
          </div>
        </div>;
      })}
    </div>

    {catalog.length === 0 && <div role={catalogError ? "alert" : undefined} style={{ padding: 18, border: "1px solid #232323", borderRadius: 12, color: "#aaa", fontSize: 11 }}>{catalogLoading ? "Loading plans…" : "Plan catalog unavailable. Prices and checkout cannot be shown."}{catalogError && <button onClick={() => void plans.refreshCatalog()} style={{ ...buttonStyle, marginLeft: 10 }}>Retry</button>}</div>}

    {current?.initial_checkout_allowed === false && portalAvailable === false && <div style={{ marginTop: 14, color: "#999", fontSize: 11 }}>Subscriber management is currently unavailable. Your current and scheduled access is shown above.</div>}

    <div style={{ marginTop: 14, color: "#888", fontSize: 11, lineHeight: 1.6 }}>Changing to a lower plan does not delete existing beats or PROJECT files. Existing PROJECT files remain available to read and download. If your library exceeds the new beat limit, new beat creation pauses until you are below that limit.</div>

    {error && <div role="alert" style={{ marginTop: 12, padding: 10, border: "1px solid #542020", background: "#241010", borderRadius: 8, color: "#e6a0a0", fontSize: 10 }}>{error}</div>}
  </>;
}
