import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App.jsx";

// best-effort renderer error capture -> electron/main.cjs -> logs/*.log,
// so a bug report can be a log file instead of a DevTools screenshot.
// securitypolicyviolation matters most here: a blocked CSP directive
// (e.g. a missing img-src scheme) doesn't throw, so nothing else catches it.
if (window.meridian?.logError) {
  window.addEventListener("error", (e) => {
    window.meridian.logError(`error: ${e.message} at ${e.filename}:${e.lineno}`);
  });
  window.addEventListener("unhandledrejection", (e) => {
    window.meridian.logError(`unhandledrejection: ${e.reason?.stack || e.reason}`);
  });
  document.addEventListener("securitypolicyviolation", (e) => {
    window.meridian.logError(
      `securitypolicyviolation: ${e.violatedDirective} blocked ${e.blockedURI}`
    );
  });
}

class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }
  static getDerivedStateFromError(error) {
    return { error };
  }
  componentDidCatch(error, info) {
    const msg = `React ErrorBoundary: ${error?.stack || error}\n${info?.componentStack || ""}`;
    window.meridian?.logError?.(msg);
  }
  render() {
    if (!this.state.error) return this.props.children;
    const msg = this.state.error?.message || String(this.state.error);
    return (
      <div
        style={{
          height: "100vh",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          gap: 14,
          padding: 28,
          background: "#0C0C0C",
          color: "#ECECEC",
          fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif',
          textAlign: "center",
        }}
      >
        <div style={{ fontSize: 20, fontWeight: 600 }}>Something went wrong</div>
        <div style={{ maxWidth: 460, fontSize: 13, color: "#9E9E9E", lineHeight: 1.5, wordBreak: "break-word" }}>
          {msg}
        </div>
        <button
          type="button"
          onClick={() => window.location.reload()}
          style={{
            marginTop: 4,
            padding: "8px 16px",
            borderRadius: 8,
            border: 0,
            background: "#CBB898",
            color: "#17140E",
            fontSize: 13,
            fontWeight: 600,
            cursor: "pointer",
          }}
        >
          Reload Splicer Lab
        </button>
      </div>
    );
  }
}

ReactDOM.createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>
);
