import type { ReactNode } from "react";
import { CircleAlert, MonitorSmartphone } from "lucide-react";
import { Spinner } from "./loading";

export function StreamState({ label, device, pending, failed, children }: {
  label: string;
  device?: string;
  pending?: boolean;
  failed?: boolean;
  children?: ReactNode;
}) {
  return (
    <div className="stream-state" data-slot="stream-state">
      <span className="stream-art" aria-hidden="true">
        {failed ? <CircleAlert /> : <MonitorSmartphone />}
      </span>
      <div role={failed ? "alert" : "status"}>
        <strong>{pending && <Spinner />}{label}</strong>
        {device && <p>{device}</p>}
      </div>
      {children}
    </div>
  );
}
