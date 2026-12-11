import { TooltipProvider } from "./components/ui/tooltip";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { AuthGate } from "./components/AuthGate";
import { UpdateNotice } from "./components/UpdateNotice";

import { syncPwaViewport } from "./lib/pwa-viewport";
import App from "./App";
import "./styles/index.css";

syncPwaViewport();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ErrorBoundary>
      <TooltipProvider delayDuration={400}>
        <AuthGate>
          <App />
        </AuthGate>
      </TooltipProvider>
      <UpdateNotice />
    </ErrorBoundary>
  </StrictMode>,
);
