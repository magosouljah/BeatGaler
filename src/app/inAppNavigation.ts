import type { MouseEvent } from "react";

/**
 * `onClick` para enlaces internos: cambia de ruta sin recargar la página (WebExperience escucha `popstate`). La medición sin almacenamiento
 * solo enlaza al visitante con su cuenta mientras la página no se recargue. Un clic con tecla modificadora o con otro botón conserva el
 * comportamiento del navegador (nueva pestaña, etc.).
 */
export function openInApp(event: MouseEvent<HTMLAnchorElement>) {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  window.history.pushState(null, "", event.currentTarget.href);
  window.scrollTo(0, 0);
  window.dispatchEvent(new PopStateEvent("popstate"));
}
