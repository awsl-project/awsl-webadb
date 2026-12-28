import type { ReactNode } from "react";
import { CircleAlert } from "lucide-react";

export function Alert({ icon, children }: { icon?: ReactNode; children: ReactNode }) {
  return (
    <div data-slot="alert" className="inline-error" role="alert">
      {icon ?? <CircleAlert aria-hidden="true" size={18} />}
      {children}
    </div>
  );
}
