import { Smartphone } from "lucide-react";
import { Button } from "./ui/button";

export function DevicePrompt({ description, onConnect }: {
  description: string;
  onConnect: () => void;
}) {
  return (
    <section className="device-prompt">
      <span className="grid size-14 place-items-center rounded-2xl bg-primary/10 text-primary">
        <Smartphone className="size-7" aria-hidden="true" />
      </span>
      <h2 className="mt-5 text-lg font-semibold">尚未连接设备</h2>
      <p className="mt-1 mb-6 text-sm leading-6 text-balance text-muted-foreground">{description}</p>
      <Button className="rounded-xl px-6" onClick={onConnect}>连接设备</Button>
    </section>
  );
}
