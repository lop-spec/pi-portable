"use client";

import { useEffect } from "react";

export function PwaRegistration() {
  useEffect(() => {
    // The desktop already serves the signed local build through its protocol.
    // A web offline cache here can mask an installed desktop update.
    if (window.location.origin === "https://piweb.invalid" || process.env.NODE_ENV !== "production" || !("serviceWorker" in navigator)) {
      return;
    }

    const register = () => {
      // Per-build tag (next.config.ts): a new overlay build under the same package version still
      // registers a new worker, whose activate step drops the previous build's caches (P29).
      const buildTag = process.env.NEXT_PUBLIC_BUILD_TAG ?? process.env.NEXT_PUBLIC_APP_VERSION ?? "dev";
      const scriptUrl = `/sw.js?v=${encodeURIComponent(buildTag)}`;

      void navigator.serviceWorker.register(scriptUrl, {
        scope: "/",
        updateViaCache: "none",
      }).catch((error: unknown) => {
        console.error("Failed to register the Pi Web service worker:", error);
      });
    };

    if (document.readyState === "complete") {
      register();
      return;
    }

    window.addEventListener("load", register, { once: true });
    return () => window.removeEventListener("load", register);
  }, []);

  return null;
}
