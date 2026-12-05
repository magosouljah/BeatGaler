// P-1: the web Publisher exists only in a development build with this switch on. Production never includes it.
export const publisherDevEnabled = import.meta.env.DEV && import.meta.env.VITE_PUBLISHER_DEV === "true";
