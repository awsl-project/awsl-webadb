import { expect, mock, spyOn, test } from "bun:test";
import { startBrowserCamera } from "../src/web/lib/browser-camera";

test("a lost webcam registration response releases the track and only its own producer", async () => {
  const track = Object.assign(new EventTarget(), { stop: mock(() => {}) });
  const stream = { getTracks: () => [track], getVideoTracks: () => [track] };
  const video = { videoWidth: 640, videoHeight: 480, play: async () => {} };
  const canvas = { getContext: () => ({}) };
  const deletes: { url: string; body: unknown }[] = [];
  const requests = spyOn(globalThis, "fetch").mockImplementation(
    async (url, init) => {
      if (init?.method === "POST") throw new TypeError("response lost");
      if (init?.method === "DELETE")
        deletes.push({
          url: String(url),
          body: JSON.parse(String(init.body)),
        });
      return Response.json({ ok: true });
    },
  );
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: async () => stream },
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      createElement: (tag: string) => (tag === "video" ? video : canvas),
    },
  });
  try {
    const producerId = crypto.randomUUID();
    await expect(
      startBrowserCamera(
        "2",
        producerId,
        "original",
        "",
        new AbortController(),
        () => {},
      ),
    ).rejects.toThrow("response lost");
    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(deletes).toEqual([
      { url: "/api/system-camera?transportId=2", body: { producerId } },
    ]);
  } finally {
    requests.mockRestore();
    Reflect.deleteProperty(navigator, "mediaDevices");
    Reflect.deleteProperty(globalThis, "document");
  }
});
