import { createRoot } from "react-dom/client";
import { bindDocumentLanguage } from "@/lib/document-language";

bindDocumentLanguage(document.documentElement);

function BorrowConfirmPage() {
  const params = new URLSearchParams(window.location.search);
  const requestId = params.get("requestId") ?? "";
  const title = params.get("title") ?? "Browser tab";
  const allowLabel = params.get("allow") ?? "Allow";
  const denyLabel = params.get("deny") ?? "Deny";
  const heading = params.get("heading") ?? "Agent wants to borrow a tab";
  const body =
    params.get("body") ??
    `Allow the AI agent to temporarily move "${title}" into the Agent Window?`;

  const decide = (allowed: boolean) => {
    void chrome.runtime
      .sendMessage({ kind: "bsk-borrow-window-decision", requestId, allowed })
      .finally(() => {
        window.close();
      });
  };

  return (
    <main
      style={{
        fontFamily: "system-ui, -apple-system, sans-serif",
        padding: "20px",
        maxWidth: "420px",
        margin: "0 auto",
        color: "#111827",
      }}
    >
      <h1 style={{ fontSize: "16px", fontWeight: 600, margin: "0 0 8px" }}>{heading}</h1>
      <p style={{ fontSize: "13px", lineHeight: 1.5, color: "#4b5563", margin: "0 0 18px" }}>
        {body}
      </p>
      <div style={{ display: "flex", gap: "10px", justifyContent: "flex-end" }}>
        <button
          type="button"
          onClick={() => decide(false)}
          style={{
            padding: "8px 14px",
            borderRadius: "6px",
            border: "1px solid #d1d5db",
            background: "#ffffff",
            cursor: "pointer",
            fontSize: "13px",
          }}
        >
          {denyLabel}
        </button>
        <button
          type="button"
          onClick={() => decide(true)}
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
          {allowLabel}
        </button>
      </div>
    </main>
  );
}

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(<BorrowConfirmPage />);
}
