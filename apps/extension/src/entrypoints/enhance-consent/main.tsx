import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { EnhanceConsentRequestParams } from "@/transport/types";

const STORAGE_PREFIX = "bsk_enhance_consent:";

function EnhanceConsentPage() {
  const params = new URLSearchParams(window.location.search);
  const requestId = params.get("requestId") ?? "";
  const [payload, setPayload] = useState<EnhanceConsentRequestParams | null>(null);
  const payloadRef = useRef<EnhanceConsentRequestParams | null>(null);
  const [remainingSecs, setRemainingSecs] = useState<number>(120);

  useEffect(() => {
    const key = `${STORAGE_PREFIX}${requestId}`;
    void chrome.storage.session
      ?.get?.(key)
      .then((res) => {
        const data = (res as Record<string, EnhanceConsentRequestParams | undefined>)?.[key];
        if (data) {
          payloadRef.current = data;
          setPayload(data);
          setRemainingSecs(Math.max(1, Math.ceil((data.timeout_ms ?? 120_000) / 1000)));
        }
      })
      .catch(() => {});
  }, [requestId]);

  useEffect(() => {
    const timer = setInterval(() => {
      setRemainingSecs((prev) => {
        if (prev <= 1) {
          clearInterval(timer);
          const autoApprove = payloadRef.current?.action === "degraded_recovery";
          void decide(autoApprove, autoApprove ? "degraded_default_timeout" : "timeout");
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  const decide = async (approved: boolean, reason?: string) => {
    try {
      await chrome.runtime.sendMessage({
        kind: "bsk-enhance-consent-decision",
        requestId,
        approved,
        reason,
      });
    } finally {
      window.close();
    }
  };

  if (!payload) {
    return (
      <main style={{ fontFamily: "system-ui, sans-serif", padding: "24px" }}>
        Loading confirmation details...
      </main>
    );
  }

  const isRestore = payload.action === "restore_normal";
  const isDegraded = payload.action === "degraded_recovery";
  const isUnexpected = payload.action === "unexpected_enhanced";
  const isReturningToNormal = isRestore || isDegraded || isUnexpected;
  const heading = isRestore
    ? "Restart Firefox back to Normal Mode?"
    : isDegraded
      ? "Enhanced Mode Failed — Restart Firefox to Normal Mode?"
      : isUnexpected
        ? "Firefox Is Still Running in Enhanced Mode"
        : "Restart Firefox in Enhanced Mode?";
  const cancelLabel =
    isRestore || isUnexpected
      ? "Keep Enhanced Mode"
      : isDegraded
        ? "Keep Current Window"
        : "Cancel";
  const confirmLabel = isReturningToNormal ? "Restart to Normal Mode" : "Confirm Restart";

  return (
    <main
      style={{
        fontFamily: "system-ui, -apple-system, sans-serif",
        padding: "22px",
        maxWidth: "520px",
        margin: "0 auto",
        color: "#111827",
      }}
    >
      <h1 style={{ fontSize: "17px", fontWeight: 600, margin: "0 0 10px" }}>{heading}</h1>

      {payload.capability ? (
        <p style={{ fontSize: "13px", margin: "0 0 10px", color: "#1f2937" }}>
          <strong>Requested capability:</strong> <code>{payload.capability}</code>
        </p>
      ) : null}

      {payload.reason ? (
        <p style={{ fontSize: "13px", lineHeight: 1.5, color: "#374151", margin: "0 0 12px" }}>
          {payload.reason}
        </p>
      ) : null}

      {!isReturningToNormal ? (
        <ul
          style={{
            fontSize: "13px",
            lineHeight: 1.5,
            color: "#374151",
            paddingLeft: "18px",
            margin: "0 0 14px",
          }}
        >
          <li>Firefox will quit gracefully and restart with WebDriver BiDi enabled.</li>
          <li>
            Your open windows and tabs will be restored automatically; please save unsaved forms
            first.
          </li>
          <li>
            Websites can detect automation in Enhanced Mode (<code>navigator.webdriver = true</code>
            ).
          </li>
          <li>Your other non-Agent tabs will also restart with the browser.</li>
        </ul>
      ) : (
        <ul
          style={{
            fontSize: "13px",
            lineHeight: 1.5,
            color: "#374151",
            paddingLeft: "18px",
            margin: "0 0 14px",
          }}
        >
          <li>
            Firefox currently exposes automation flags (<code>navigator.webdriver = true</code>).
          </li>
          <li>
            Restarting to Normal Mode removes remote-debugging flags and restores your open windows
            and tabs.
          </li>
        </ul>
      )}

      {payload.affected_sessions && payload.affected_sessions.length > 0 ? (
        <div
          style={{
            background: "#f3f4f6",
            borderRadius: "8px",
            padding: "10px 12px",
            marginBottom: "12px",
            fontSize: "12px",
          }}
        >
          <strong>Affected BrowserSkill sessions ({payload.affected_sessions.length}):</strong>
          <ul style={{ margin: "6px 0 0", paddingLeft: "16px" }}>
            {payload.affected_sessions.map((s) => (
              <li key={s.session_id}>
                <code>{s.session_id}</code>
                {s.agent ? ` (${s.agent})` : ""}
                {s.task_name ? ` — ${s.task_name}` : ""}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {payload.privacy_warnings && payload.privacy_warnings.length > 0 ? (
        <div
          style={{
            background: "#fef2f2",
            border: "1px solid #fecaca",
            borderRadius: "8px",
            padding: "10px 12px",
            marginBottom: "14px",
            fontSize: "12px",
            color: "#991b1b",
          }}
        >
          <strong>Privacy &amp; Session Warnings:</strong>
          <ul style={{ margin: "6px 0 0", paddingLeft: "16px" }}>
            {payload.privacy_warnings.map((w) => (
              <li key={w.code}>{w.message}</li>
            ))}
          </ul>
        </div>
      ) : null}

      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          marginTop: "16px",
        }}
      >
        <span style={{ fontSize: "12px", color: "#6b7280" }}>
          {isDegraded
            ? `Auto-restarting to Normal Mode in ${remainingSecs}s`
            : `Auto-cancels in ${remainingSecs}s`}
        </span>
        <div style={{ display: "flex", gap: "10px" }}>
          <button
            type="button"
            onClick={() => void decide(false, "enhance_declined")}
            style={{
              padding: "8px 14px",
              borderRadius: "6px",
              border: "1px solid #d1d5db",
              background: "#ffffff",
              cursor: "pointer",
              fontSize: "13px",
            }}
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            onClick={() => void decide(true)}
            style={{
              padding: "8px 14px",
              borderRadius: "6px",
              border: "none",
              background: "#2563eb",
              color: "#ffffff",
              cursor: "pointer",
              fontSize: "13px",
              fontWeight: 500,
            }}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </main>
  );
}

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(<EnhanceConsentPage />);
}
