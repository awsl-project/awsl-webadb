import { TooltipProvider } from "./components/ui/tooltip";
import { lazy, StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { AuthGate } from "./components/AuthGate";
import { UpdateNotice } from "./components/UpdateNotice";

import { syncPwaViewport } from "./lib/pwa-viewport";
import "./styles/index.css";

const App = lazy(() => import("./App"));

syncPwaViewport();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ErrorBoundary>
      <TooltipProvider delayDuration={400}>
        <AuthGate>
          <Suspense fallback={null}>
            <App />
          </Suspense>
        </AuthGate>
      </TooltipProvider>
      <UpdateNotice />
    </ErrorBoundary>
  </StrictMode>,
);
