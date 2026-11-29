/// <reference types="vite/client" />

export const ANALYTICS_CONSENT_KEY = "nexcivic_analytics_consent";
export const GA_MEASUREMENT_ID = (import.meta.env.VITE_GA_MEASUREMENT_ID || "G-Q7Y2KKXC1W").trim();

declare global {
  interface Window {
    dataLayer?: any[];
    gtag?: (...args: any[]) => void;
  }
}

let initializedMeasurementId: string | null = null;

/**
 * Reads persisted analytics consent without throwing in restricted storage contexts.
 */
export function getAnalyticsConsent(): "granted" | "denied" | null {
  try {
    const stored = localStorage.getItem(ANALYTICS_CONSENT_KEY);
    return stored === "granted" || stored === "denied" ? stored : null;
  } catch {
    return null;
  }
}

/**
 * CSP-safe Google Analytics 4 bootstrapper (no inline script tags required).
 * Loads gtag.js dynamically only when a valid Measurement ID is configured and user consent is granted.
 */
export function initGA4(measurementId: string | null | undefined = GA_MEASUREMENT_ID): boolean {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return false;
  }

  if (getAnalyticsConsent() !== "granted") {
    return false;
  }

  const cleanId = (measurementId || "").trim();
  if (!/^G-[A-Z0-9]{4,}$/i.test(cleanId)) {
    return false;
  }

  if (initializedMeasurementId === cleanId) {
    return true;
  }

  window.dataLayer = window.dataLayer || [];
  if (typeof window.gtag !== "function") {
    window.gtag = function gtag(..._args: any[]) {
      window.dataLayer!.push(arguments);
    };
  }

  const existingScript = document.querySelector(`script[data-nexcivic-ga4="${cleanId}"]`);
  if (!existingScript) {
    const script = document.createElement("script");
    script.async = true;
    script.src = `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(cleanId)}`;
    script.setAttribute("data-nexcivic-ga4", cleanId);
    document.head.appendChild(script);
  }

  window.gtag("js", new Date());
  window.gtag("config", cleanId, {
    send_page_view: false,
    anonymize_ip: true,
  });

  initializedMeasurementId = cleanId;
  return true;
}

/**
 * Sends a non-PII SPA page_view event to GA4 once initialized and consented.
 */
export function trackPageView(pagePath: string, pageTitle?: string): void {
  if (
    typeof window === "undefined" ||
    !initializedMeasurementId ||
    getAnalyticsConsent() !== "granted" ||
    typeof window.gtag !== "function"
  ) {
    return;
  }

  window.gtag("event", "page_view", {
    page_path: pagePath,
    page_title: pageTitle || document.title,
  });
}
