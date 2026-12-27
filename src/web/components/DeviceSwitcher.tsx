import { useEffect, useState } from "react";
import { Check, Smartphone, Usb, Wifi } from "lucide-react";
import type { NodeSummary } from "../../shared/nodes";
import type { RememberedDevice } from "../../shared/remembered-devices";
import type { DeviceRecord } from "../types";
import { sessionRequest } from "../lib/app-sessions";
import { createHyperConnectClient } from "../lib/hyperconnect";
import { isNetworkDevice } from "../utils";

export interface SavedConnection {
  nodeId: string;
  name: string;
  address: string;
  accountId?: string;
  paused: boolean;
}

export interface DeviceSwitcherProps {
  nodes: NodeSummary[];
  devices: DeviceRecord[];
  current: DeviceRecord | null;
  onSelect: (device: DeviceRecord) => void;
  onReconnect: (item: SavedConnection) => Promise<boolean>;
}

export function DeviceSwitcher({ nodes, devices, current, onSelect, onReconnect, onClose }:
  DeviceSwitcherProps & { onClose: () => void }) {
  const [saved, setSaved] = useState<SavedConnection[]>([]);
  const [pending, setPending] = useState<SavedConnection>();
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let cancelled = false;
    const active = nodes.filter(node => node.local || node.status === "online");
    void Promise.all(active.map(async ({ id: nodeId }) => {
      const [accounts, adb] = await Promise.all([
        createHyperConnectClient(nodeId).listAccounts().catch(() => []),
        sessionRequest<RememberedDevice[]>("/api/connections", "GET", undefined, nodeId).catch(() => []),
      ]);
      return [
        ...accounts.flatMap(account => (account.rememberedDevices ?? []).map(phone => ({
          nodeId, accountId: account.id, address: phone.ip, name: phone.name || phone.ip, paused: phone.paused,
        }))),
        ...adb.map(({ address, paused }) => ({ nodeId, address, name: address, paused })),
      ];
    })).then(groups => {
      if (cancelled) return;
      setSaved(groups.flat());
      setLoading(false);
    });
    return () => { cancelled = true; };
  }, [nodes]);

  const live = devices.filter(device => device.state === "device");
  const offline = saved.filter(item => !live.some(device =>
    device.nodeId === item.nodeId && (item.accountId
      ? device.hyperConnect?.accountId === item.accountId && device.hyperConnect.ip === item.address
      : !device.hyperConnect && device.serial === item.address)));
  const nodeLabel = (id?: string) => nodes.length > 1 ? (nodes.find(n => n.id === id)?.name ?? id) + " · " : "";
  return (
    <section aria-label="切换设备" className="space-y-1">
      <div className="px-1 text-xs font-medium opacity-70">切换设备 · {live.length} 台在线</div>
      {live.map(device => {
        const phone = device.hyperConnect;
        const Icon = phone ? Smartphone : isNetworkDevice(device.serial) ? Wifi : Usb;
        const address = phone?.ip ?? device.serial;
        const label = device.model || address;
        return (
          <button key={device.nodeId + "/" + device.transportId} type="button"
            className="phone-device-row" aria-pressed={current === device} disabled={!!pending}
            onClick={() => {
              if (current !== device) onSelect(device);
              onClose();
            }}>
            <Icon className="size-4 shrink-0" aria-hidden="true" />
            <span className="min-w-0 flex-1">
              <span className="block truncate font-medium">{label}</span>
              <span className="block truncate text-xs opacity-70">
                {nodeLabel(device.nodeId)}{phone ? "Hyper Connect" : "ADB"}{label !== address && " · " + address}
              </span>
            </span>
            {current === device && <Check className="size-4 shrink-0" aria-hidden="true" />}
          </button>
        );
      })}
      {offline.length > 0 && <div className="px-1 pt-2 text-xs font-medium opacity-70">已记住的设备</div>}
      {offline.map(item => (
        <button type="button" className="phone-device-row" key={JSON.stringify([item.nodeId, item.accountId, item.address])}
          disabled={!!pending} onClick={async () => {
            setPending(item);
            try {
              if (await onReconnect(item)) onClose();
            } finally {
              setPending(undefined);
            }
          }}>
          <Smartphone className="size-4 shrink-0 opacity-60" aria-hidden="true" />
          <span className="min-w-0 flex-1">
            <span className="block truncate font-medium">{item.name}</span>
            <span className="block truncate text-xs opacity-70">
              {nodeLabel(item.nodeId)}{item.accountId ? "Hyper Connect" : "ADB"} · {item.paused ? "已暂停" : "离线"}
            </span>
          </span>
          <span className="shrink-0 text-xs">{pending === item ? "连接中…" : "重新连接"}</span>
        </button>
      ))}
      {!live.length && !offline.length && <p className="px-1 py-2 text-sm opacity-70">
        {loading ? "正在读取设备…" : "暂无设备，请先添加连接"}
      </p>}
    </section>
  );
}
