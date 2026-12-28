import type { ComponentProps, ReactNode } from "react";
import { cn } from "@/lib/utils";
import { Button } from "./button";

export function WindowBar(props: ComponentProps<"div">) {
  return <div data-slot="window-bar" {...props} />;
}

export function WindowTitle({ icon, children, className, ...props }: ComponentProps<"h2"> & { icon: ReactNode }) {
  return (
    <h2 data-slot="window-title" className={cn("window-title", className)} {...props}>
      <span className="window-title-icon" aria-hidden="true">{icon}</span>
      <span>{children}</span>
    </h2>
  );
}

export function WindowAction({ className, ...props }: ComponentProps<typeof Button>) {
  return (
    <Button variant="ghost" size="icon"
      className={cn("window-action size-8 max-[900px]:size-11", className)} {...props} />
  );
}
