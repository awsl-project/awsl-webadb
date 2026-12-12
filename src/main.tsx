import { TooltipProvider } from "./components/ui/tooltip";
import { lazy, StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { Loading } from "./components/ui/loading";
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
          <Suspense fallback={<Loading layout="startup" label="正在打开工作台" />}>
            <App />
          </Suspense>
        </AuthGate>
      </TooltipProvider>
      <UpdateNotice />
    </ErrorBoundary>
  </StrictMode>,
);
