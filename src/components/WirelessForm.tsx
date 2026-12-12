import { useState } from "react";
import { parseDeviceAddress } from "../../shared/address";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Segments } from "./ui/choice";
import type { ConnectViewProps } from "./ConnectView";

export function WirelessForm({ nodeId, busy, pendingAction, onConnect, onPair, onClose }:
  Pick<ConnectViewProps, "onConnect" | "onPair" | "pendingAction"> & {
    nodeId: string;
    busy: boolean;
    onClose: () => void;
  }
) {
  const [wirelessStep, setWirelessStep] = useState<"connect" | "pair">("connect");
  const [wifiAddress, setWifiAddress] = useState("");
  const [pairAddress, setPairAddress] = useState("");
  const [pairCode, setPairCode] = useState("");

  return (
    <div className="grid gap-3 rounded-xl border border-border bg-background p-3">
      <Segments
        label="无线连接方式"
        value={wirelessStep}
        onChange={setWirelessStep}
        disabled={busy}
        options={[
          { value: "connect", label: "已配对" },
          { value: "pair", label: "首次配对" },
        ]}
      />
      {wirelessStep === "pair" ? (
        <form
          className="grid grid-cols-[minmax(0,1fr)_auto] gap-2.5 sm:grid-cols-[minmax(0,1fr)_120px_auto]"
          onSubmit={async (e) => {
            e.preventDefault();
            if (busy) return;
            const host = await onPair(pairAddress, pairCode, nodeId);
            if (host) {
              setWifiAddress(`${host}:`);
              setPairCode("");
              setWirelessStep("connect");
            }
          }}
        >
          <Input
            className="col-span-2 sm:col-span-1"
            aria-label="配对地址"
            value={pairAddress}
            onChange={(e) => setPairAddress(e.target.value)}
            placeholder="配对地址 IP:端口"
            disabled={busy}
            required
          />
          <Input
            value={pairCode}
            onChange={(e) => setPairCode(e.target.value)}
            aria-label="配对码"
            placeholder="6 位配对码"
            inputMode="numeric"
            maxLength={6}
            disabled={busy}
            required
          />
          <Button
            size="sm"
            loading={pendingAction === "ADB Wi-Fi 配对"}
            disabled={
              busy ||
              !parseDeviceAddress(pairAddress) ||
              !/^\d{6}$/.test(pairCode.trim())
            }
            type="submit"
          >
            配对
          </Button>
        </form>
      ) : (
        <form
          className="grid gap-2.5 sm:grid-cols-[1fr_auto]"
          onSubmit={async (e) => {
            e.preventDefault();
            if (busy) return;
            await onConnect(wifiAddress, nodeId);
            setWifiAddress("");
            onClose();
          }}
        >
          <Input
            value={wifiAddress}
            onChange={(e) => setWifiAddress(e.target.value)}
            aria-label="无线连接地址"
            placeholder="连接地址 IP:端口"
            disabled={busy}
            required
          />
          <Button
            size="sm"
            loading={pendingAction === "ADB Wi-Fi 连接"}
            disabled={busy || !parseDeviceAddress(wifiAddress)}
            type="submit"
          >
            连接手机
          </Button>
        </form>
      )}
    </div>
  );
}
