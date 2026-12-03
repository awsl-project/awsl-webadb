export type ConnectionAction = "remember" | "connect" | "disconnect" | "forget";
export interface RememberedDevice {
  address: string;
  paused: boolean;
  state: "online" | "connecting" | "offline" | "unauthorized" | "paused";
}
