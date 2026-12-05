import { lazy, Suspense, useEffect, useState } from "react";
import { hasRememberedWebSessionMarker } from "../features/auth/webSessionBootstrap";
import { galleryLocation } from "./galleryLocation";
const LandingPage = lazy(() => import("../features/design/LANDING/LandingPage"));
const LegalPage = lazy(() => import("../features/design/LANDING/LegalPage"));
const AuthenticatedPage = lazy(() => import("./WebGalleryEntry"));

// Quien vuelve con una sesión recordada (o con un marcador antiguo de la paginación en la raíz) entra directo a la Gallery. Se resuelve antes del
// primer render para que la Landing no llegue a pintarse, y con replaceState para que Atrás no vuelva a ella. Si la sesión ya caducó, el gate
// muestra el inicio de sesión y borra el indicador, así que no hay bucle.
function entryPath() {
  const path = window.location.pathname.replace(/\/$/, "") || "/";
  if (path !== "/" || !(hasRememberedWebSessionMarker() || new URLSearchParams(window.location.search).has("bgPage"))) return path;
  window.history.replaceState(null, "", galleryLocation());
  return "/gallery";
}

export default function WebExperience() {
  const [path, setPath] = useState(entryPath);
  useEffect(() => {
    const update = () => setPath(entryPath());
    window.addEventListener("popstate", update);
    // pageshow cubre la vuelta desde la caché de páginas del navegador, que restaura la Landing sin volver a ejecutar el arranque.
    window.addEventListener("pageshow", update);
    return () => { window.removeEventListener("popstate", update); window.removeEventListener("pageshow", update); };
  }, []);
  useEffect(() => { document.title = path === "/" ? "BeatGaler — Your beats, organized" : path === "/privacy" ? "Privacy Policy — BeatGaler" : path === "/terms" ? "Terms of Service — BeatGaler" : "BeatGaler — Gallery"; }, [path]);
  return <Suspense fallback={<main aria-busy="true" aria-label="Loading BeatGaler" />}>
    {path === "/" ? <LandingPage /> : path === "/privacy" || path === "/terms" ? <LegalPage kind={path === "/privacy" ? "privacy" : "terms"}/> : ["/gallery", "/login", "/signup"].includes(path)
      ? <AuthenticatedPage initialPhase={path === "/signup" ? "register" : "login"} />
      : <main data-public-page-ready="true" style={{ padding:40 }}><h1>Page not found</h1><a href="/">Back to BeatGaler</a></main>}
  </Suspense>;
}
