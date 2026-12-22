import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
} from "react";
import type { DesktopWindowState } from "../components/DesktopWindow";
import type { InstalledApp, MirrorViewport } from "../types";
import { ANDROID_KEYS, videoPoint, wheelScroll } from "../lib/android-input";
import { cameraStopRequested, startBrowserCamera } from "../lib/browser-camera";
import { streamBrowserMicrophone } from "../lib/browser-microphone";
import { createAppSessionsClient, sessionRequest } from "../lib/app-sessions";
import { isMeshNodeId, isMeshNodeRelayed, nodeFetch } from "../lib/node-transport";
import { MAX_MESH_BODY_BYTES } from "../../shared/mesh/protocol";
import { LOCAL_NODE_ID, nodeApiPath } from "../../shared/nodes";
import type {
  CameraState,
  SessionSnapshot,
} from "../../shared/sessions";
import { formatError } from "../utils";
import { appKey, appLabel } from "../../shared/apps";
import type { CameraAspect } from "../../shared/camera-formats";
import { useDeviceAudio } from "./useDeviceAudio";
import { AppPreview } from "../lib/app-preview";

const windowBorder = 2;
const windowChrome = 42 + 48 + windowBorder;

export interface AppWindow extends DesktopWindowState {
  app: InstalledApp;
  displayId: number;
  viewport: MirrorViewport;
  restoreViewport?: MirrorViewport;
  pending: string;
  error: string;
  running: boolean;
  wideCapable: boolean;
  landscape: boolean;
  nativeKeyboard: boolean;
  keyboardMode: "auto" | "phone" | "computer";
  textDialogOpen: boolean;
  textInput: string;
  inputPending: boolean;
  audioAvailable: boolean;
  audioMuted: boolean;
  cameraTest: boolean;
  revision: number;
  focusedAt: number;
  inspectorOpen?: boolean;
  /** Set from the window's own button; otherwise follows the device menu. */
  debugVideo?: boolean;
}

export function useAppWindows(
  transportId: string,
  deviceId: string,
  compact: boolean,
  nextZIndex: () => number,
  onMessage: (message: string) => void,
  apps: InstalledApp[],
  frontToolZIndex: number,
  previewFloor: number,
  nodeId = LOCAL_NODE_ID,
) {
  const appSessions = useMemo(() => createAppSessionsClient(nodeId), [nodeId]);
  const refreshSnapshot = useRef<(() => void) | null>(null);
  const [windows, setWindows] = useState<AppWindow[]>([]);
  const activeWindow = windows
    .filter(item => item.open && !item.minimized && item.zIndex > frontToolZIndex)
    .sort((a, b) => b.zIndex - a.zIndex)[0];
  const activeId = activeWindow?.id ?? "";
  const previewScope = compact ? activeId : undefined;
  const [camera, setCamera] = useState<CameraState>();
  const [cameraPending, setCameraPending] = useState(false);
  const [microphone, setMicrophone] = useState<{
    id: string;
    active: boolean;
    shared: boolean;
  }>();
  const microphoneCapture = useRef<{
    id: string;
    shared: boolean;
    controller: AbortController;
  } | null>(null);
  const pendingCapture = useRef<AbortController | null>(null);
  const browserCaptures = useRef(new Map<string, AbortController>());
  const lastProducer = useRef("");
  useEffect(() => {
    const stop = () => {
      for (const capture of browserCaptures.current.values()) capture.abort();
      microphoneCapture.current?.controller.abort();
    };
    window.addEventListener("pagehide", stop);
    return () => {
      window.removeEventListener("pagehide", stop);
      stop();
    };
  }, [nodeId, transportId]);
  const windowsRef = useRef(windows);
  windowsRef.current = windows;
  const appsRef = useRef(apps);
  appsRef.current = apps;
  const messageRef = useRef(onMessage);
  messageRef.current = onMessage;
  const canvases = useRef(
    new Map<string, RefObject<HTMLCanvasElement | null>>(),
  );
  const previews = useRef(new Map<string, AppPreview>());
  const pendingChanges = useRef(new Map<string, number>());
  const resizeTimers = useRef(new Map<string, number>());
  const scroll = useRef({ id: "", time: 0, delta: 0, direction: 0, busy: false });
  const pointers = useRef(
    new Map<string, { pointerId: number; lastMove: number; live: boolean }>(),
  );
  const audio = useDeviceAudio(transportId, deviceId, onMessage, nodeId);
  useEffect(() => {
    if (!windows.length) void audio.stop();
  }, [windows.length, audio.stop]);
  const report = useCallback(
    (error: unknown) => messageRef.current(formatError(error)),
    [],
  );
  const stopMicrophone = useCallback((id?: string) => {
    const capture = microphoneCapture.current;
    if (!capture) return;
    if (!id || capture.shared || capture.id === id) {
      capture.controller.abort();
    }
  }, []);
  const toggleMicrophone = (id: string) => {
    const current = microphoneCapture.current;
    if (current) {
      if (current.shared || current.id === id) stopMicrophone();
      else report(new Error("请先关闭当前窗口的麦克风"));
      return;
    }
    const controller = new AbortController();
    const capture = { id, shared: false, controller };
    microphoneCapture.current = capture;
    setMicrophone({ id, active: false, shared: false });
    const clear = () => {
      if (microphoneCapture.current !== capture) return;
      microphoneCapture.current = null;
      setMicrophone(undefined);
    };
    controller.signal.addEventListener("abort", clear, { once: true });
    void streamBrowserMicrophone(
      id,
      controller.signal,
      (shared) => {
        if (microphoneCapture.current !== capture) return;
        capture.shared = shared;
        setMicrophone({ id, active: true, shared });
      },
      nodeId,
    )
      .catch((error) => {
        if (!controller.signal.aborted) report(error);
      })
      .finally(clear);
  };
  const patchWindow = useCallback((id: string, patch: Partial<AppWindow>) => {
    setWindows((current) =>
      current.map((item) => (item.id === id ? { ...item, ...patch } : item)),
    );
  }, []);
  const applySnapshot = useCallback(
    (state: SessionSnapshot) => {
      const sessions = state.sessions.filter(
        (item) => item.transportId === transportId,
      );
      const capture = microphoneCapture.current;
      if (
        capture &&
        (capture.shared
          ? !sessions.some((item) => !item.minimized)
          : !sessions.some((item) => item.id === capture.id && !item.minimized))
      )
        capture.controller.abort();
      const currentCamera = state.cameras.find(
        (item) => item.transportId === transportId,
      );
      const producerId = currentCamera?.enabled ? currentCamera.producerId : "";
      if (lastProducer.current !== producerId) {
        browserCaptures.current
          .get(lastProducer.current)
          ?.abort(cameraStopRequested);
        lastProducer.current = producerId;
      }
      setCamera(currentCamera);
      const raised = new Map<string, number>();
      for (const session of [...sessions].sort((a, b) => a.focusedAt - b.focusedAt)) {
        const previous = windowsRef.current.find(item => item.id === session.id);
        if (previous?.focusedAt !== session.focusedAt)
          raised.set(session.id, nextZIndex());
      }
      setWindows((current) =>
        sessions.map((session, index) => {
          const previous = current.find((item) => item.id === session.id);
          const app = appsRef.current.find(
            (item) => appKey(item) === appKey(session),
          ) ||
            previous?.app || {
              packageName: session.packageName,
              userId: session.userId,
              name: session.packageName,
              icon: "android",
              hue: 150,
              system: false,
            };
          const maxHeight = Math.max(220, Math.min(740, window.innerHeight - 130));
          const aspect = session.width / session.height;
          const width = Math.min(
            session.width > session.height ? 960 : 440,
            window.innerWidth - 32,
            (maxHeight - windowChrome) * aspect + windowBorder,
          );
          const height = (width - windowBorder) / aspect + windowChrome;
          const x = Math.max(16, (window.innerWidth - width) / 2 + index * 24);
          const normal = previous?.restoreViewport ?? session;
          const landscape = normal.width > normal.height;
          const rotated = previous && previous.landscape !== landscape;
          return {
            id: session.id,
            open: true,
            maximized: false,
            x,
            y: 76 + index * 20,
            width,
            height,
            textInput: "",
            inputPending: false,
            ...previous,
            keyboardMode: previous?.keyboardMode ?? "auto",
            textDialogOpen: !session.minimized && Boolean(previous?.textDialogOpen),
            ...(rotated ? { x, width, height } : {}),
            app,
            displayId: session.displayId,
            viewport: { width: session.width, height: session.height },
            revision: session.revision,
            focusedAt: session.focusedAt,
            minimized: session.minimized,
            nativeKeyboard: session.nativeKeyboard,
            running: true,
            pending: "",
            error:
              previous && previous.revision === session.revision ? previous.error : "",
            wideCapable: !session.fixedAspect,
            landscape,
            cameraTest: session.cameraTest,
            audioAvailable: true,
            audioMuted: true,
            zIndex: raised.get(session.id) ?? previous?.zIndex ?? 0,
          };
        }),
      );
    },
    [transportId, nextZIndex],
  );
  useEffect(() => {
    let active = true;
    lastProducer.current = "";
    windowsRef.current = [];
    setWindows([]);
    setCamera(undefined);
    if (!transportId) return;
    if (isMeshNodeId(nodeId)) {
      let pending = false;
      let again = false;
      const poll = async () => {
        if (!active || document.hidden || pending) return;
        pending = true;
        try {
          const snap = await appSessions.snapshot();
          if (active && !again) applySnapshot(snap);
        } catch {
          // Retry on the next poll.
        } finally {
          pending = false;
          if (again) {
            again = false;
            void poll();
          }
        }
      };
      refreshSnapshot.current = () => {
        if (pending) again = true;
        else void poll();
      };
      void poll();
      const timer = window.setInterval(poll, 2500);
      document.addEventListener("visibilitychange", poll);
      return () => {
        active = false;
        refreshSnapshot.current = null;
        window.clearInterval(timer);
        document.removeEventListener("visibilitychange", poll);
      };
    }
    const events = new EventSource(nodeApiPath(nodeId, "/api/app-events"));
    events.onmessage = (event) => {
      if (active) applySnapshot(JSON.parse(event.data) as SessionSnapshot);
    };
    return () => {
      active = false;
      events.close();
    };
  }, [appSessions, applySnapshot, nodeId, report, transportId]);
  useEffect(() => {
    setWindows((current) =>
      current.map((item) => ({
        ...item,
        app: apps.find((app) => appKey(app) === appKey(item.app)) || item.app,
      })),
    );
  }, [apps]);
  const getCanvasRef = useCallback((id: string) => {
    let ref = canvases.current.get(id);
    if (!ref) {
      ref = { current: null };
      canvases.current.set(id, ref);
    }
    return ref;
  }, []);
  const visibility = useRef({ previewScope, previewFloor });
  visibility.current = { previewScope, previewFloor };
  useEffect(() => {
    const streams = previews.current;
    let followUp = 0;
    const tick = () => {
      const { previewScope, previewFloor } = visibility.current;
      const floor = windowsRef.current.reduce((z, item) =>
        item.open && !item.minimized && item.restoreViewport ? Math.max(z, item.zIndex - 1) : z,
        previewFloor);
      const visible = document.hidden ? [] : windowsRef.current.filter(
        item => !item.minimized && item.open && item.zIndex > floor &&
          (previewScope === undefined || previewScope === item.id),
      );
      for (const [id, stream] of streams) {
        const item = visible.find(item => item.id === id);
        if (item?.revision === stream.revision && item.displayId === stream.displayId &&
            stream.canvas === canvases.current.get(id)?.current) continue;
        stream.stop();
        streams.delete(id);
      }
      for (const item of visible) {
        const canvas = canvases.current.get(item.id)?.current;
        if (!canvas || pendingChanges.current.has(item.id)) continue;
        let stream = streams.get(item.id);
        if (!stream) {
          stream = new AppPreview(canvas, item.revision, nodeId, transportId, item.displayId, item.id);
          streams.set(item.id, stream);
        }
        void stream.read().then(updated => {
          if (!updated || streams.get(item.id) !== stream) return;
          if (item.error) patchWindow(item.id, { error: "" });
          // Keep reading while the picture changes instead of waiting for the next tick.
          if (!followUp && !isMeshNodeRelayed(nodeId))
            followUp = window.setTimeout(() => {
              followUp = 0;
              tick();
            }, 4);
        }).catch(error => {
          if (streams.get(item.id) === stream) patchWindow(item.id, { error: formatError(error) });
        });
      }
    };
    const timer = window.setInterval(tick, 125);
    tick();
    return () => {
      clearInterval(timer);
      clearTimeout(followUp);
      for (const stream of streams.values()) stream.stop();
      streams.clear();
    };
  }, [nodeId, transportId, patchWindow]);
  useEffect(
    () => () => {
      for (const timer of resizeTimers.current.values()) clearTimeout(timer);
      resizeTimers.current.clear();
      scroll.current = { id: "", time: 0, delta: 0, direction: 0, busy: false };
      pointers.current.clear();
      canvases.current.clear();
    },
    [nodeId, transportId],
  );
  const changeWindow = useCallback(
    async (id: string, body: object | null) => {
      const changes = pendingChanges.current;
      changes.set(id, (changes.get(id) ?? 0) + 1);
      if (!body || "width" in body || "height" in body || "restart" in body) {
        previews.current.get(id)?.stop();
        previews.current.delete(id);
      }
      try {
        if (body) {
          await appSessions.update(id, body);
        } else {
          await appSessions.close(id);
          patchWindow(id, { open: false });
        }
        refreshSnapshot.current?.();
      } catch (error) {
        report(error);
      } finally {
        const remaining = (changes.get(id) ?? 1) - 1;
        if (remaining) changes.set(id, remaining);
        else changes.delete(id);
      }
    },
    [appSessions, patchWindow, report],
  );
  useEffect(() => {
    if (!activeId) return;
    const touch = window.matchMedia("(pointer: coarse)");
    const syncKeyboard = () => {
      if (document.hidden) return;
      const item = windowsRef.current.find((item) => item.id === activeId);
      if (!item) return;
      const nativeKeyboard = item.keyboardMode === "auto" ? touch.matches : item.keyboardMode === "phone";
      if (nativeKeyboard !== Boolean(item.nativeKeyboard))
        void changeWindow(activeId, { nativeKeyboard });
    };
    syncKeyboard();
    touch.addEventListener("change", syncKeyboard);
    document.addEventListener("visibilitychange", syncKeyboard);
    return () => {
      touch.removeEventListener("change", syncKeyboard);
      document.removeEventListener("visibilitychange", syncKeyboard);
    };
  }, [activeId, activeWindow?.keyboardMode, changeWindow]);
  const action = useCallback(
    async (id: string, body: object) => {
      previews.current.get(id)?.wake();
      try {
        await appSessions.action(id, body);
      } catch (error) {
        report(error);
      }
    },
    [appSessions, report],
  );
  const focusWindow = useCallback(
    (id: string) => {
      const item = windowsRef.current.find((item) => item.id === id);
      if (!item || (id === activeId && !item.minimized)) return;
      patchWindow(id, { minimized: false, zIndex: nextZIndex() });
      changeWindow(id, { focus: true });
    },
    [activeId, nextZIndex, patchWindow, changeWindow],
  );
  const openApp = useCallback(
    (app: InstalledApp, cameraTest = false) => {
      if (!transportId) {
        onMessage("请先连接设备");
        return;
      }
      onMessage(`正在打开 ${appLabel(app)}`);
      void appSessions
        .open({
          transportId,
          packageName: app.packageName,
          userId: app.userId,
          cameraTest,
        })
        .then(() => refreshSnapshot.current?.())
        .catch(report);
    },
    [appSessions, transportId, onMessage, report],
  );
  const closeWindow = useCallback(
    (id: string) => {
      const capture = microphoneCapture.current;
      if (
        capture &&
        (capture.shared
          ? !windowsRef.current.some((item) => item.id !== id && !item.minimized)
          : capture.id === id)
      )
        stopMicrophone();
      clearTimeout(resizeTimers.current.get(id));
      resizeTimers.current.delete(id);
      void changeWindow(id, null);
    },
    [changeWindow, stopMicrophone],
  );
  const closePackage = useCallback(
    (packageName: string) => {
      for (const item of windowsRef.current)
        if (appKey(item.app) === packageName) closeWindow(item.id);
    },
    [closeWindow],
  );
  const minimizeWindow = useCallback(
    (id: string) => {
      const capture = microphoneCapture.current;
      if (
        capture &&
        (capture.shared
          ? !windowsRef.current.some((item) => item.id !== id && !item.minimized)
          : capture.id === id)
      )
        stopMicrophone();
      changeWindow(id, { minimized: true });
    },
    [stopMicrophone, changeWindow],
  );
  const minimizeAll = useCallback(() => {
    windowsRef.current.forEach((item) => minimizeWindow(item.id));
  }, [minimizeWindow]);
  const toggleWindow = useCallback(
    (id: string) => {
      const item = windowsRef.current.find((item) => item.id === id);
      if (item && activeId === id && !item.minimized) minimizeWindow(id);
      else focusWindow(id);
    },
    [activeId, focusWindow, minimizeWindow],
  );
  const setWindowMode = (item: AppWindow, mode: "normal" | "fit" | "fill") => {
    clearTimeout(resizeTimers.current.get(item.id));
    patchWindow(item.id, {
      maximized: mode === "fit",
      fitPosition: undefined,
      restoreViewport: mode === "fill" ? item.viewport : undefined,
    });
    if (item.restoreViewport) void changeWindow(item.id, item.restoreViewport);
  };
  const resizeDisplay = useCallback(
    (id: string, width: number, height: number) => {
      const item = windowsRef.current.find((item) => item.id === id);
      if (!item || item.maximized || compact) return;
      width = Math.min(width, window.innerWidth);
      height = Math.min(height, window.innerHeight - 98);
      const filling = Boolean(item.restoreViewport);
      if (!item.wideCapable) {
        const aspect = item.viewport.width / item.viewport.height;
        if (Math.abs(width - item.width) > Math.abs(height - item.height))
          height = (width - windowBorder) / aspect + windowChrome;
        width = (height - windowChrome) * aspect + windowBorder;
      }
      if (
        !filling && (Math.abs(item.width - width) >= 1 ||
        Math.abs(item.height - height) >= 1)
      )
        patchWindow(id, { width, height });
      clearTimeout(resizeTimers.current.get(id));
      if (!item.wideCapable) return;
      resizeTimers.current.set(
        id,
        window.setTimeout(() => {
          resizeTimers.current.delete(id);
          const current = windowsRef.current.find((item) => item.id === id);
          if (!current || current.maximized || filling !== Boolean(current.restoreViewport)) return;
          const aspect = (width - windowBorder) / Math.max(160, height - windowChrome);
          if (
            Math.abs(
              aspect - current.viewport.width / current.viewport.height,
            ) < (filling ? 0.0005 : 0.03)
          )
            return;
          changeWindow(id, {
            width: Math.max(
              320,
              Math.round(aspect >= 1 ? 1920 : 1920 * aspect),
            ),
            height: Math.max(
              320,
              Math.round(aspect >= 1 ? 1920 / aspect : 1920),
            ),
          });
        }, filling ? 100 : 500),
      );
    },
    [compact, patchWindow, changeWindow],
  );
  const rotateWindow = useCallback(
    (id: string) => {
      const item = windowsRef.current.find((item) => item.id === id);
      if (item)
        changeWindow(id, {
          width: item.viewport.height,
          height: item.viewport.width,
        });
    },
    [changeWindow],
  );
  const point = (
    id: string,
    event: {
      clientX: number;
      clientY: number;
      currentTarget: HTMLCanvasElement;
    },
  ) => {
    const item = windowsRef.current.find((item) => item.id === id);
    return item
      ? videoPoint(
          event.clientX,
          event.clientY,
          event.currentTarget.getBoundingClientRect(),
          item.viewport,
        )
      : null;
  };
  const pointerDown = (id: string, event: PointerEvent<HTMLCanvasElement>) => {
    if (event.button !== 0 || pointers.current.has(id)) return;
    const position = point(id, event);
    if (!position) return;
    event.preventDefault();
    event.currentTarget.focus();
    event.currentTarget.setPointerCapture(event.pointerId);
    scroll.current.id = "";
    // One gesture never mixes both ways of sending.
    const live = Boolean(
      previews.current.get(id)?.touch(0, position.pointerX, position.pointerY, event.timeStamp),
    );
    pointers.current.set(id, { pointerId: event.pointerId, lastMove: 0, live });
    focusWindow(id);
    if (live) return;
    void action(id, {
      type: "touch",
      action: 0,
      x: position.pointerX,
      y: position.pointerY,
    });
  };
  const pointerMove = (id: string, event: PointerEvent<HTMLCanvasElement>) => {
    const pointer = pointers.current.get(id);
    if (
      !pointer ||
      pointer.pointerId !== event.pointerId ||
      Date.now() - pointer.lastMove < (pointer.live ? 4 : 50)
    )
      return;
    const position = point(id, event);
    if (!position) return;
    pointer.lastMove = Date.now();
    event.preventDefault();
    const sent = previews.current.get(id)?.touch(2, position.pointerX, position.pointerY, event.timeStamp);
    if (pointer.live && sent) return;
    pointer.live = false;
    void action(id, {
      type: "touch",
      action: 2,
      x: position.pointerX,
      y: position.pointerY,
    });
  };
  const pointerUp = (id: string, event: PointerEvent<HTMLCanvasElement>) => {
    const pointer = pointers.current.get(id);
    if (pointer?.pointerId !== event.pointerId) return;
    pointers.current.delete(id);
    const position = point(id, event);
    if (!position) return;
    event.preventDefault();
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
    const type = event.type === "pointerup" ? 1 : 3;
    if (pointer.live && previews.current.get(id)?.touch(type, position.pointerX, position.pointerY, event.timeStamp))
      return;
    void action(id, {
      type: "touch",
      action: type,
      x: position.pointerX,
      y: position.pointerY,
    });
  };
  const inputText = useCallback(
    async (id: string, value: string) => {
      patchWindow(id, { inputPending: true });
      try {
        await appSessions.action(id, { type: "setText", value });
        patchWindow(id, { textInput: "", textDialogOpen: false });
      } catch (error) {
        report(error);
      } finally {
        patchWindow(id, { inputPending: false });
      }
    },
    [appSessions, patchWindow, report],
  );
  const keyDown = (id: string, event: KeyboardEvent<HTMLCanvasElement>) => {
    if (
      event.nativeEvent.isComposing ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey
    )
      return;
    const keyCode = ANDROID_KEYS[event.key];
    if (keyCode !== undefined) {
      event.preventDefault();
      void action(id, { type: "key", keyCode });
    } else if (event.key.length === 1) {
      event.preventDefault();
      const char = event.key;
      const symbols: Record<string, number> = {
        " ": 62,
        "+": 81,
        "-": 69,
        "*": 17,
        "/": 76,
        ".": 56,
        ",": 55,
        "=": 70,
        "@": 77,
      };
      const printable = /^[0-9]$/.test(char)
        ? 7 + Number(char)
        : /^[a-z]$/i.test(char)
          ? 29 + char.toLowerCase().charCodeAt(0) - 97
          : symbols[char];
      void action(
        id,
        printable === undefined
          ? { type: "insertText", value: char }
          : {
              type: "key",
              keyCode: printable,
              metaState: /^[A-Z]$/.test(char) ? 1 : 0,
            },
      );
    }
  };
  const pasteText = (id: string, event: ClipboardEvent<HTMLCanvasElement>) => {
    event.preventDefault();
    void action(id, {
      type: "insertText",
      value: event.clipboardData.getData("text").slice(0, 4096),
    });
  };
  const wheel = async (id: string, event: WheelEvent) => {
    const canvas = canvases.current.get(id)?.current;
    if (!canvas || !event.deltaY || pointers.current.has(id)) return;
    const state = scroll.current;
    const { scrollY } = wheelScroll(event);
    const direction = Math.sign(scrollY);
    if (state.id !== id || event.timeStamp - state.time > 240) {
      state.delta = 0;
      state.direction = 0;
    }
    state.id = id;
    state.time = event.timeStamp;
    if (state.direction === direction) {
      state.delta = 0;
      return;
    }
    if (state.delta * scrollY < 0) state.delta = 0;
    state.delta = Math.max(-1, Math.min(1, state.delta + scrollY));
    if (state.busy || Math.abs(state.delta) < 0.12) return;
    const position = point(id, {
      clientX: event.clientX,
      clientY: event.clientY,
      currentTarget: canvas,
    });
    if (!position) return;
    const { pointerX: x, pointerY: y, videoHeight } = position;
    const offset = direction * Math.max(0.5, Math.abs(state.delta)) * Math.min(videoHeight / 3, 300);
    state.delta = 0;
    const endY = Math.round(Math.max(0, Math.min(videoHeight - 1, y + offset)));
    if (Math.abs(endY - y) < 24) return;
    state.direction = direction;
    state.busy = true;
    try {
      await action(id, {
        type: "swipe", x, y, endX: x, endY, duration: 60, fling: false,
      });
    } finally {
      state.busy = false;
    }
  };
  const cameraPath = `/api/system-camera?transportId=${encodeURIComponent(transportId)}`;
  const cameraOperation = useCallback(
    async (operation: () => Promise<unknown>) => {
      if (!transportId) throw new Error("请先连接设备");
      setCameraPending(true);
      try {
        await operation();
      } finally {
        setCameraPending(false);
      }
    },
    [transportId],
  );
  const startWebcam = (aspect: CameraAspect, facingMode: string) =>
    cameraOperation(async () => {
      const capture = new AbortController();
      pendingCapture.current = capture;
      const producerId = crypto.randomUUID();
      browserCaptures.current.set(producerId, capture);
      capture.signal.addEventListener(
        "abort",
        () => browserCaptures.current.delete(producerId),
        { once: true },
      );
      try {
        await startBrowserCamera(
          transportId,
          producerId,
          aspect,
          facingMode,
          capture,
          report,
          nodeId,
        );
      } catch (error) {
        capture.abort();
        throw error;
      } finally {
        if (pendingCapture.current === capture) pendingCapture.current = null;
      }
    });
  const startCameraFile = useCallback(
    (file: File, kind: "image" | "video", aspect: CameraAspect) =>
      cameraOperation(async () => {
        if (isMeshNodeId(nodeId) && file.size > MAX_MESH_BODY_BYTES) {
          throw new Error(
            "通过 Mesh 隧道上传的相机媒体文件不能超过 11 MiB，请压缩文件或改用媒体 URL",
          );
        }
        const response = await nodeFetch(
          nodeId,
          `/api/system-camera/file?transportId=${encodeURIComponent(transportId)}&kind=${kind}&name=${encodeURIComponent(file.name)}&aspect=${encodeURIComponent(aspect)}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/octet-stream" },
            body: file,
            timeoutMs: 120_000,
            signal: AbortSignal.timeout(120_000),
          },
        );
        if (!response.ok)
          throw new Error((await response.json()).message || "上传或解码失败");
      }),
    [cameraOperation, nodeId, transportId],
  );
  const startCameraUrl = useCallback(
    (url: string, kind: "image" | "video" | "stream", aspect: CameraAspect) =>
      cameraOperation(() =>
        sessionRequest(
          `/api/system-camera/url?transportId=${encodeURIComponent(transportId)}`,
          "POST",
          { url, kind, aspect },
          nodeId,
        ),
      ),
    [cameraOperation, nodeId, transportId],
  );
  const stopSystemCamera = useCallback(
    () =>
      cameraOperation(() => {
        const producerId = camera?.producerId;
        if (producerId)
          browserCaptures.current.get(producerId)?.abort(cameraStopRequested);
        return sessionRequest(
          cameraPath,
          "DELETE",
          {
            producerId,
            cancelPending: true,
          },
          nodeId,
        );
      }),
    [cameraOperation, cameraPath, camera?.producerId, nodeId],
  );
  const pauseCamera = useCallback(
    (paused: boolean) =>
      cameraOperation(() =>
        sessionRequest(
          `/api/system-camera/pause?transportId=${encodeURIComponent(transportId)}`,
          "POST",
          { paused },
          nodeId,
        ),
      ),
    [cameraOperation, nodeId, transportId],
  );
  return {
    windows: windows.map((item) => ({
      ...item,
      contentAspect: compact || item.maximized || !item.wideCapable
        ? item.viewport.width / item.viewport.height
        : (item.width - windowBorder) / (item.height - windowChrome),
      audioMuted: !audio.playing,
      microphone: !microphone
        ? undefined
        : microphone.shared && microphone.active
          ? item.minimized
            ? undefined
            : "active"
          : microphone.id === item.id
            ? microphone.active
              ? "active"
              : "pending"
            : undefined,
    })),
    activeId,
    patchWindow,
    getCanvasRef,
    openApp,
    closeWindow,
    closePackage,
    focusWindow,
    minimizeWindow,
    minimizeAll,
    toggleWindow,
    setWindowMode,
    resizeDisplay,
    rotateWindow,
    runningPackages: new Set(windows.map((item) => appKey(item.app))),
    retryWindow: (id: string) => changeWindow(id, { restart: true }),
    pointerDown,
    pointerMove,
    pointerUp,
    keyDown,
    pasteText,
    wheel,
    inputText,
    pressBack: (id: string) => action(id, { type: "key", keyCode: 4 }),
    pressEnter: (id: string) => action(id, { type: "key", keyCode: 66 }),
    toggleAudio: () => {
      void audio.toggle();
    },
    toggleMicrophone,
    cameraEnabled: camera?.enabled || false,
    camera,
    cameraPending,
    cancelWebcam: pendingCapture.current
      ? () => pendingCapture.current?.abort()
      : undefined,
    startWebcam,
    startCameraFile,
    startCameraUrl,
    pauseCamera,
    stopSystemCamera,
  };
}
