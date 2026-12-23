export type AppVideoMode = "auto" | "speed" | "quality";

export function videoProfile(mode: unknown, relayed = false) {
  if (relayed) {
    if (mode === "speed") return { start: 400_000, max: 550_000, side: 540 };
    if (mode === "quality") return { start: 1_200_000, max: 4_000_000, side: 1080 };
    return { start: 550_000, max: 2_000_000, side: 720 };
  }
  if (mode === "speed") return { start: 1_500_000, max: 2_000_000, side: 1280 };
  if (mode === "quality") return { start: 8_000_000, max: 12_000_000, side: 1920 };
  return { start: 4_000_000, max: 12_000_000, side: 1920 };
}
