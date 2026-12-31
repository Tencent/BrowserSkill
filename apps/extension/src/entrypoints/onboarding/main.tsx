import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";

function OnboardingPage() {
  const [granted, setGranted] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void chrome.permissions
      .contains({ origins: ["<all_urls>"] })
      .then((ok) => setGranted(ok))
      .catch(() => setGranted(false));
  }, []);

  const requestAccess = async () => {
    setError(null);
    try {
      const ok = await chrome.permissions.request({ origins: ["<all_urls>"] });
      setGranted(ok);
      if (!ok) {
        setError("Permission was not granted. Click the button again to authorize site access.");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <main
      style={{
        fontFamily: "system-ui, -apple-system, sans-serif",
        maxWidth: "560px",
        margin: "48px auto",
        padding: "28px",
        borderRadius: "12px",
        border: "1px solid #e5e7eb",
        color: "#111827",
      }}
    >
      <h1 style={{ fontSize: "20px", fontWeight: 600, margin: "0 0 12px" }}>
        BrowserSkill for Firefox — Site Access Setup
      </h1>
      <p style={{ fontSize: "14px", lineHeight: 1.6, color: "#374151", margin: "0 0 16px" }}>
        Firefox requires explicit permission before BrowserSkill can read and interact with pages
        inside your Agent Window. BrowserSkill only injects scripts into tabs controlled by an
        active BrowserSkill session — your other tabs remain untouched.
      </p>
      {granted ? (
        <div
          style={{
            padding: "12px 16px",
            borderRadius: "8px",
            background: "#ecfdf5",
            color: "#065f46",
            fontSize: "14px",
          }}
        >
          Site access is enabled. You can close this tab and use BrowserSkill with <code>bsk</code>.
        </div>
      ) : (
        <div>
          <button
            type="button"
            onClick={() => void requestAccess()}
            style={{
              padding: "10px 18px",
              borderRadius: "8px",
              border: "none",
              background: "#2563eb",
              color: "#ffffff",
              fontSize: "14px",
              fontWeight: 500,
              cursor: "pointer",
            }}
          >
            Grant Site Access (&lt;all_urls&gt;)
          </button>
          {error ? (
            <p style={{ color: "#b91c1c", fontSize: "13px", marginTop: "12px" }}>{error}</p>
          ) : null}
        </div>
      )}
    </main>
  );
}

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(<OnboardingPage />);
}
