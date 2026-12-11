import { useEffect, useState } from "react";
import { useDesk } from "@/lib/trading/store";

/**
 * Full-screen loader that is part of the server-rendered HTML, so it paints immediately while the app code and your
 * desk load. It leaves as soon as the desk has answered (or after a few seconds, so it can never get stuck).
 */
export function BootLoader() {
  const ready = useDesk((s) => s.booted && s.source !== "connecting");
  const [gone, setGone] = useState(false);
  const [timedOut, setTimedOut] = useState(false);
  useEffect(() => {
    const t = window.setTimeout(() => setTimedOut(true), 6000);
    return () => window.clearTimeout(t);
  }, []);
  const hide = ready || timedOut;
  useEffect(() => {
    if (!hide) return;
    const t = window.setTimeout(() => setGone(true), 450);
    return () => window.clearTimeout(t);
  }, [hide]);
  if (gone) return null;
  return (
    <div
      id="helios-boot"
      role="status"
      aria-live="polite"
      aria-label="Loading Helios Desk"
      style={{
        position: "fixed", inset: 0, zIndex: 9999, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 18,
        background: "#101512", color: "#d6ee6b", transition: "opacity .4s ease", opacity: hide ? 0 : 1, pointerEvents: hide ? "none" : "auto",
      }}
    >
      <style>{`@keyframes helios-spin{to{transform:rotate(360deg)}}@keyframes helios-pulse{0%,100%{opacity:.55}50%{opacity:1}}@media (prefers-reduced-motion:reduce){.helios-ring{animation:none!important}}`}</style>
      <div style={{ position: "relative", width: 72, height: 72 }}>
        <div className="helios-ring" style={{ position: "absolute", inset: 0, borderRadius: "50%", border: "3px solid rgba(214,238,107,.18)", borderTopColor: "#d6ee6b", animation: "helios-spin 0.9s linear infinite" }} />
        <div style={{ position: "absolute", inset: 22, borderRadius: "50%", background: "#d6ee6b", animation: "helios-pulse 1.6s ease-in-out infinite" }} />
      </div>
      <div style={{ fontFamily: "Outfit, system-ui, sans-serif", fontWeight: 600, letterSpacing: ".02em" }}>Helios Desk</div>
      <div style={{ fontFamily: "system-ui, sans-serif", fontSize: 13, opacity: 0.7 }}>Loading your desk…</div>
    </div>
  );
}
