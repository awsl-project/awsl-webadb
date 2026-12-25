import type { Express } from "express";
import express from "express";
import { escapeArg, type AdbServerClient } from "@yume-chan/adb";
import {
  CALL_LOG_QUERY_KEYS,
  SMS_QUERY_KEYS,
  isValidDialNumber,
  isValidSmsNumber,
  normalizePhoneNumber,
  parseCallLog,
  parseServiceCallParcelOk,
  parseSmsMessages,
  parseSubscriptions,
  parseTelephonyRegistry,
  type CallLogItem,
  type PhoneStatus,
  type SimCardInfo,
  type SmsMessageItem,
  type SmsSendResult,
  type SwitchSimResult,
} from "../shared/phone";
import {
  formatBridgeStatus,
  type PhoneBridgeManager,
} from "./phone-bridge";

const DTMF_KEYCODES: Record<string, string> = {
  "0": "7",
  "1": "8",
  "2": "9",
  "3": "10",
  "4": "11",
  "5": "12",
  "6": "13",
  "7": "14",
  "8": "15",
  "9": "16",
  "*": "17",
  "#": "18",
};

const CALL_CONTROL_KEYCODES: Record<string, string> = {
  mute: "91",
  "vol-up": "24",
  "vol-down": "25",
};

const SWITCH_COOLDOWN_MS = 15_000;
const lastSwitchAt = new Map<string, number>();
const activeSwitches = new Set<string>();

function clampLimit(raw: unknown, fallback: number, max: number): number {
  const n = Number.parseInt(String(raw ?? ""), 10);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(n, max);
}

function requireSubscriptionId(value: unknown) {
  const id = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof id !== "number" || !Number.isInteger(id) || id <= 0 || id >= 2147483647) {
    throw new Error("请先选择可用的 SIM 卡");
  }
  return id;
}

function readSubscriptions(output: string) {
  const simsUnavailable = !output.trim() ||
    /Permission Denial|SecurityException|Can't find service:\s*isub\b|DUMP TIMEOUT/i.test(output);
  return { ...parseSubscriptions(simsUnavailable ? "" : output), simsUnavailable };
}

function requireActiveSim(isub: string, subId: number | null) {
  const sim = readSubscriptions(isub).sims.find((s) => s.active && s.id === subId);
  if (!sim) throw new Error("无法确认所选 SIM 卡，请刷新后重试");
  return sim;
}

export function installPhoneApi(
  app: Express,
  adbClient: AdbServerClient,
  bridgeManager?: PhoneBridgeManager,
) {
  const selectDevice = async (value: unknown) => {
    const raw = String(value ?? "").trim();
    const devices = await adbClient.getDevices(["device"]);
    if (!raw) {
      if (devices.length !== 1) {
        throw new Error(
          devices.length === 0
            ? "未检测到已授权的 Android 设备"
            : "检测到多台设备，请指定 transport ID",
        );
      }
      return devices[0]!;
    }
    if (!/^\d{1,20}$/.test(raw)) throw new Error("无效的 transport ID");
    const found = devices.find((item) => String(item.transportId) === raw);
    if (!found) throw new Error(`未找到 transport ID 为 ${raw} 的在线设备`);
    return found;
  };

  const withAdb = async <T>(
    transportId: unknown,
    work: (
      adb: Awaited<ReturnType<AdbServerClient["createAdb"]>>,
      device: Awaited<ReturnType<typeof selectDevice>>,
    ) => Promise<T>,
  ) => {
    const target = await selectDevice(transportId);
    const adb = await adbClient.createAdb({ transportId: target.transportId });
    try {
      return await work(adb, target);
    } finally {
      await adb.close().catch(() => undefined);
    }
  };

  app.get("/api/device/phone/status", async (req, res) => {
    try {
      const live = await bridgeManager?.getIfLive(String(req.query.transportId ?? ""));
      if (live) {
        const raw = await live.request("status");
        res.setHeader("Cache-Control", "no-store");
        res.json(formatBridgeStatus(live.transportId, live.serial, raw));
        return;
      }

      const status = await withAdb(req.query.transportId, async (adb, target): Promise<PhoneStatus> => {
        const run = (command: string[]) =>
          adb.subprocess.noneProtocol.spawn(command).wait().toString();

        const [
          manufacturer,
          model,
          androidVersion,
          sdkRaw,
          batteryOut,
          registryOut,
          isubOut,
        ] = await Promise.all([
          run(["getprop", "ro.product.manufacturer"]).catch(() => ""),
          run(["getprop", "ro.product.model"]).catch(() => ""),
          run(["getprop", "ro.build.version.release"]).catch(() => ""),
          run(["getprop", "ro.build.version.sdk"]).catch(() => "0"),
          run(["dumpsys", "battery"]).catch(() => ""),
          run(["dumpsys", "telephony.registry"]).catch(() => ""),
          run(["dumpsys", "isub"]).catch(() => ""),
        ]);

        const level = Number(batteryOut.match(/level:\s*(\d+)/i)?.[1]);
        const scale = Number(batteryOut.match(/scale:\s*(\d+)/i)?.[1]) || 100;
        const statusCode = batteryOut.match(/status:\s*(\d+)/i)?.[1] ?? "";
        const batteryLevel = Number.isFinite(level)
          ? Math.round((level / scale) * 100)
          : null;
        const batteryCharging = statusCode === "2" || statusCode === "5";

        const { call, signalBySlot } = parseTelephonyRegistry(registryOut);
        const { sims, defaultVoiceSubId, defaultSmsSubId, simsUnavailable } = readSubscriptions(isubOut);

        for (const sim of sims) {
          if (sim.slot >= 0) {
            const sig = signalBySlot.get(sim.slot);
            if (sig) {
              sim.signalLevel = sig.level;
              sim.signalDbm = sig.dbm;
              sim.networkType = sig.networkType;
              sim.serviceState = sig.serviceState;
            }
          }
        }

        if (call.simSlot !== null) {
          const matchedSim = sims.find((s) => s.active && s.slot === call.simSlot);
          if (matchedSim) {
            call.subscriptionId = matchedSim.id;
          }
        }

        const sdkVersion = Number.parseInt(sdkRaw.trim(), 10) || 0;

        return {
          transportId: String(target.transportId),
          serial: target.serial,
          manufacturer: manufacturer.trim() || "—",
          model: model.trim() || "Android 设备",
          androidVersion: androidVersion.trim() || "—",
          sdkVersion,
          batteryLevel,
          batteryCharging,
          call,
          sims,
          simsUnavailable,
          defaultVoiceSubId,
          defaultSmsSubId,
          bridgeMode: "adb",
          updatedAt: Date.now(),
        };
      });

      res.setHeader("Cache-Control", "no-store");
      res.json(status);
    } catch (error) {
      res.status(400).json({
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.get("/api/device/phone/sms", async (req, res) => {
    try {
      const limit = clampLimit(req.query.limit, 100, 300);
      const beforeId = Number.parseInt(String(req.query.beforeId ?? "0"), 10) || 0;
      const numberFilter = String(req.query.number ?? "").trim();
      const queryFilter = String(req.query.q ?? "").trim().toLowerCase();
      const subFilterRaw = String(req.query.subscriptionId ?? "").trim();
      const subFilter = /^\d+$/.test(subFilterRaw) ? Number.parseInt(subFilterRaw, 10) : null;

      const live = await bridgeManager?.getIfLive(String(req.query.transportId ?? ""));
      if (live) {
        const raw = await live.request("history", {
          limit: numberFilter || queryFilter || subFilter !== null ? 200 : limit,
          ...(beforeId > 0 ? { beforeId } : {}),
        });
        let messages = (Array.isArray(raw.messages) ? raw.messages : []) as SmsMessageItem[];
        if (numberFilter) {
          const normalizedTarget = normalizePhoneNumber(numberFilter);
          messages = messages.filter(
            (m) =>
              m.number === numberFilter ||
              (normalizedTarget && normalizePhoneNumber(m.number) === normalizedTarget),
          );
        }
        if (subFilter !== null) {
          messages = messages.filter((m) => m.subscriptionId === subFilter);
        }
        if (queryFilter) {
          messages = messages.filter(
            (m) =>
              m.body.toLowerCase().includes(queryFilter) ||
              m.number.toLowerCase().includes(queryFilter),
          );
        }
        const page = messages.slice(0, limit);
        const nextId =
          messages.length > limit && page.length > 0
            ? page[page.length - 1]!.id
            : Number(raw.nextId ?? 0);
        res.setHeader("Cache-Control", "no-store");
        res.json({ messages: page, nextId });
        return;
      }

      const result = await withAdb(req.query.transportId, async (adb) => {
        const output = await adb.subprocess.noneProtocol
          .spawn([
            "content",
            "query",
            "--uri",
            "content://sms",
            "--projection",
            SMS_QUERY_KEYS.join(":"),
            "--sort",
            escapeArg("date DESC"),
          ])
          .wait()
          .toString();

        if (/Permission Denial|SecurityException/i.test(output)) {
          throw new Error("设备拒绝 ADB 读取短信（部分系统需在开发者选项中开启「USB 调试（安全设置）」）");
        }

        let messages = parseSmsMessages(output);
        if (beforeId > 0) {
          messages = messages.filter((m) => m.id < beforeId);
        }
        if (numberFilter) {
          const normalizedTarget = normalizePhoneNumber(numberFilter);
          messages = messages.filter(
            (m) =>
              m.number === numberFilter ||
              (normalizedTarget && normalizePhoneNumber(m.number) === normalizedTarget),
          );
        }
        if (subFilter !== null) {
          messages = messages.filter((m) => m.subscriptionId === subFilter);
        }
        if (queryFilter) {
          messages = messages.filter(
            (m) =>
              m.body.toLowerCase().includes(queryFilter) ||
              m.number.toLowerCase().includes(queryFilter),
          );
        }

        const hasMore = messages.length > limit;
        const page = messages.slice(0, limit);
        const nextId = hasMore && page.length > 0 ? page[page.length - 1]!.id : 0;
        return { messages: page, nextId };
      });

      res.setHeader("Cache-Control", "no-store");
      res.json(result);
    } catch (error) {
      res.status(400).json({
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.post(
    "/api/device/phone/sms/send",
    express.json({ limit: "16kb" }),
    async (req, res) => {
      try {
        const rawNumber = String(req.body?.number ?? "");
        const body = String(req.body?.body ?? "");
        const mode = req.body?.mode === "composer" ? "composer" : "auto";
        const requestedSubId = mode === "composer" && req.body?.subscriptionId == null
          ? null
          : requireSubscriptionId(req.body?.subscriptionId);

        if (!isValidSmsNumber(rawNumber)) {
          throw new Error("请输入有效的接收号码");
        }
        if (!body.trim() || body.length > 2000) {
          throw new Error("短信内容不能为空且不能超过 2000 字符");
        }
        const number = normalizePhoneNumber(rawNumber);

        if (mode !== "composer") {
          const live = await bridgeManager?.getIfLive(String(req.body?.transportId ?? ""));
          if (live) {
            const raw = await live.request("send", {
              number,
              body,
              subscriptionId: requestedSubId,
            });
            res.json({
              ok: true,
              mode: "direct",
              subscriptionId:
                typeof raw.subscriptionId === "number" ? raw.subscriptionId : null,
              parts: typeof raw.parts === "number" ? raw.parts : 1,
              requestId:
                typeof raw.requestId === "string" ? raw.requestId : undefined,
              message: "已通过 SmsManager 提交发送",
            } satisfies SmsSendResult);
            return;
          }
        }

        const result = await withAdb(req.body?.transportId, async (adb): Promise<SmsSendResult> => {
          const run = (command: string[]) =>
            adb.subprocess.noneProtocol.spawn(command).wait().toString();

          const openComposer = async (subId: number | null, message: string): Promise<SmsSendResult> => {
            const cmd = [
              "am",
              "start",
              "-a",
              "android.intent.action.SENDTO",
              "-d",
              escapeArg(`smsto:${number}`),
              "--es",
              "sms_body",
              escapeArg(body),
              "--ez",
              "exit_on_sent",
              "true",
            ];
            if (subId !== null) {
              cmd.push("--ei", "android.telephony.extra.SUBSCRIPTION_INDEX", String(subId));
            }
            const out = await run(cmd);
            if (/Error:|Exception|Permission Denial/i.test(out)) {
              throw new Error(out.trim());
            }
            return { ok: true, mode: "composer", subscriptionId: subId, message };
          };

          if (mode === "composer") {
            return openComposer(requestedSubId, "已在手机端预填短信，请核对发信 SIM 卡后发送");
          }

          const [sdkRaw, isubOut] = await Promise.all([
            run(["getprop", "ro.build.version.sdk"]).catch(() => "31"),
            run(["dumpsys", "isub"]).catch(() => ""),
          ]);
          const sdk = Number.parseInt(sdkRaw.trim(), 10) || 31;
          const subId = requireActiveSim(isubOut, requestedSubId).id;

          // Attempt headless send via Android ISms Binder interface
          let args: string[];
          if (sdk >= 31) {
            args = [
              "service",
              "call",
              "isms",
              "5",
              "i32",
              String(subId),
              "s16",
              escapeArg("com.android.shell"),
              "s16",
              "null",
              "s16",
              escapeArg(number),
              "s16",
              "null",
              "s16",
              escapeArg(body),
              "s16",
              "null",
              "s16",
              "null",
              "i32",
              "1",
              "i64",
              "0",
            ];
          } else if (sdk === 30) {
            args = [
              "service",
              "call",
              "isms",
              "5",
              "i32",
              String(subId),
              "s16",
              escapeArg("com.android.shell"),
              "s16",
              "null",
              "s16",
              escapeArg(number),
              "s16",
              "null",
              "s16",
              escapeArg(body),
              "s16",
              "null",
              "s16",
              "null",
              "i32",
              "1",
            ];
          } else {
            args = [
              "service",
              "call",
              "isms",
              "7",
              "i32",
              String(subId),
              "s16",
              escapeArg("com.android.shell"),
              "s16",
              escapeArg(number),
              "s16",
              "null",
              "s16",
              escapeArg(body),
              "s16",
              "null",
              "s16",
              "null",
            ];
          }

          const parcelOut = await run(args);
          const check = parseServiceCallParcelOk(parcelOut);
          if (check.ok) {
            return {
              ok: true,
              mode: "direct",
              subscriptionId: subId,
              message: "短信已提交发送",
            };
          }

          return openComposer(
            subId,
            "当前系统限制后台直发，已在手机端预填短信，请核对发信 SIM 卡后发送",
          );
        });

        res.json(result);
      } catch (error) {
        res.status(400).json({
          message: error instanceof Error ? error.message : String(error),
        });
      }
    },
  );

  app.get("/api/device/phone/calls", async (req, res) => {
    try {
      const limit = clampLimit(req.query.limit, 60, 200);
      const beforeId = Number.parseInt(String(req.query.beforeId ?? "0"), 10) || 0;
      const subFilterRaw = String(req.query.subscriptionId ?? "").trim();
      const subFilter = /^\d+$/.test(subFilterRaw) ? Number.parseInt(subFilterRaw, 10) : null;

      const live = await bridgeManager?.getIfLive(String(req.query.transportId ?? ""));
      if (live) {
        const raw = await live.request("calls", {
          limit: subFilter !== null ? 200 : limit,
          ...(beforeId > 0 ? { beforeId } : {}),
        });
        let calls = (Array.isArray(raw.calls) ? raw.calls : []) as CallLogItem[];
        if (subFilter !== null) {
          calls = calls.filter((c) => c.subscriptionId === subFilter);
        }
        const page = calls.slice(0, limit);
        const nextId =
          calls.length > limit && page.length > 0
            ? page[page.length - 1]!.id
            : Number(raw.nextId ?? 0);
        res.setHeader("Cache-Control", "no-store");
        res.json({ calls: page, nextId });
        return;
      }

      const result = await withAdb(req.query.transportId, async (adb) => {
        const output = await adb.subprocess.noneProtocol
          .spawn([
            "content",
            "query",
            "--uri",
            "content://call_log/calls",
            "--projection",
            CALL_LOG_QUERY_KEYS.join(":"),
            "--sort",
            escapeArg("date DESC"),
          ])
          .wait()
          .toString();

        if (/Permission Denial|SecurityException/i.test(output)) {
          throw new Error("设备拒绝 ADB 读取通话记录（部分系统需开启「USB 调试（安全设置）」）");
        }

        let calls = parseCallLog(output);
        if (beforeId > 0) {
          calls = calls.filter((c) => c.id < beforeId);
        }
        if (subFilter !== null) {
          calls = calls.filter((c) => c.subscriptionId === subFilter);
        }

        const hasMore = calls.length > limit;
        const page = calls.slice(0, limit);
        const nextId = hasMore && page.length > 0 ? page[page.length - 1]!.id : 0;
        return { calls: page, nextId };
      });

      res.setHeader("Cache-Control", "no-store");
      res.json(result);
    } catch (error) {
      res.status(400).json({
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.post(
    "/api/device/phone/call/dial",
    express.json({ limit: "4kb" }),
    async (req, res) => {
      try {
        const rawNumber = String(req.body?.number ?? "");
        if (!isValidDialNumber(rawNumber)) {
          throw new Error("请输入有效的拨号号码");
        }
        const number = normalizePhoneNumber(rawNumber);
        const subId = requireSubscriptionId(req.body?.subscriptionId);

        const live = await bridgeManager?.getIfLive(String(req.body?.transportId ?? ""));
        if (live) {
          await live.request("dial", { number, subscriptionId: subId });
          res.json({ ok: true, number });
          return;
        }

        await withAdb(req.body?.transportId, async (adb) => {
          const isub = await adb.subprocess.noneProtocol.spawn(["dumpsys", "isub"]).wait().toString();
          const { slot } = requireActiveSim(isub, subId);
          const cmd = [
            "am",
            "start",
            "-a",
            "android.intent.action.CALL",
            "-d",
            escapeArg(`tel:${encodeURIComponent(number)}`),
          ];
          if (Number.isFinite(slot) && slot >= 0 && slot <= 3) {
            cmd.push("--ei", "com.android.phone.extra.slot", String(slot));
          }
          cmd.push("--ei", "subscription", String(subId));
          const output = await adb.subprocess.noneProtocol
            .spawn(cmd)
            .wait()
            .toString();
          if (/Error:|Exception|Permission Denial/i.test(output)) {
            throw new Error(output.trim());
          }
        });

        res.json({ ok: true, number });
      } catch (error) {
        res.status(400).json({
          message: error instanceof Error ? error.message : String(error),
        });
      }
    },
  );

  app.post(
    "/api/device/phone/call/answer",
    express.json({ limit: "4kb" }),
    async (req, res) => {
      try {
        const callId = String(req.body?.callId ?? "").trim();
        const live = await bridgeManager?.getIfLive(String(req.body?.transportId ?? ""));
        if (live) {
          if (!callId) {
            throw new Error("实时桥接接听需要有效的来电标识，请等待来电状态同步");
          }
          await live.request("answer", { callId });
          res.json({ ok: true });
          return;
        }
        if (callId) {
          throw new Error("实时桥接已断开，无法校验目标来电标识，已取消接听");
        }
        const expectedNumber =
          typeof req.body?.expectedNumber === "string"
            ? normalizePhoneNumber(req.body.expectedNumber)
            : "";
        const expectedSlot =
          typeof req.body?.expectedSlot === "number" && Number.isInteger(req.body.expectedSlot)
            ? req.body.expectedSlot
            : null;
        if (!expectedNumber) {
          throw new Error("纯 ADB 模式无法辨认目标来电号码，请在手机端确认接听");
        }
        await withAdb(req.body?.transportId, async (adb) => {
          const regOut = await adb.subprocess.noneProtocol
            .spawn(["dumpsys", "telephony.registry"])
            .wait()
            .toString();
          if (!regOut || /Error:|Exception|Permission Denial/i.test(regOut)) {
            throw new Error("无法重新核对当前来电状态，已取消接听");
          }
          const current = parseTelephonyRegistry(regOut).call;
          if (current.state !== "ringing") {
            throw new Error("当前已无振铃来电，已取消接听");
          }
          const currentNumber = normalizePhoneNumber(current.number);
          if (!currentNumber || currentNumber !== expectedNumber) {
            throw new Error("当前振铃号码已变化，已取消接听");
          }
          if (expectedSlot !== null && current.simSlot !== expectedSlot) {
            throw new Error("当前振铃卡槽已变化，已取消接听");
          }
          const output = await adb.subprocess.noneProtocol
            .spawn(["input", "keyevent", "5"])
            .wait()
            .toString();
          if (/Error:|Exception|Permission Denial/i.test(output)) {
            throw new Error(output.trim());
          }
        });
        res.json({ ok: true });
      } catch (error) {
        res.status(400).json({
          message: error instanceof Error ? error.message : String(error),
        });
      }
    },
  );

  app.post(
    "/api/device/phone/call/hangup",
    express.json({ limit: "4kb" }),
    async (req, res) => {
      try {
        const live = await bridgeManager?.getIfLive(String(req.body?.transportId ?? ""));
        if (live) {
          const raw = await live.request("hangup");
          if (raw.accepted === false) {
            throw new Error("设备未能挂断当前通话，请确认通话状态");
          }
          res.json({ ok: true });
          return;
        }
        await withAdb(req.body?.transportId, async (adb) => {
          const output = await adb.subprocess.noneProtocol
            .spawn(["input", "keyevent", "6"])
            .wait()
            .toString();
          if (/Error:|Exception|Permission Denial/i.test(output)) {
            throw new Error(output.trim());
          }
        });
        res.json({ ok: true });
      } catch (error) {
        res.status(400).json({
          message: error instanceof Error ? error.message : String(error),
        });
      }
    },
  );

  app.post(
    "/api/device/phone/call/dtmf",
    express.json({ limit: "4kb" }),
    async (req, res) => {
      try {
        const digit = String(req.body?.digit ?? "").trim();
        const keycode = DTMF_KEYCODES[digit];
        if (!keycode) {
          throw new Error("无效的按键（仅支持 0-9、*、#）");
        }
        await withAdb(req.body?.transportId, async (adb) => {
          const output = await adb.subprocess.noneProtocol
            .spawn(["input", "keyevent", keycode])
            .wait()
            .toString();
          if (/Error:|Exception|Permission Denial/i.test(output)) {
            throw new Error(output.trim());
          }
        });
        res.json({ ok: true, digit });
      } catch (error) {
        res.status(400).json({
          message: error instanceof Error ? error.message : String(error),
        });
      }
    },
  );

  app.post(
    "/api/device/phone/call/control",
    express.json({ limit: "4kb" }),
    async (req, res) => {
      try {
        const action = String(req.body?.action ?? "").trim();
        const keycode = CALL_CONTROL_KEYCODES[action];
        if (!keycode) {
          throw new Error("不支持的通话控制动作");
        }
        await withAdb(req.body?.transportId, async (adb) => {
          const output = await adb.subprocess.noneProtocol
            .spawn(["input", "keyevent", keycode])
            .wait()
            .toString();
          if (/Error:|Exception|Permission Denial/i.test(output)) {
            throw new Error(output.trim());
          }
        });
        res.json({ ok: true, action });
      } catch (error) {
        res.status(400).json({
          message: error instanceof Error ? error.message : String(error),
        });
      }
    },
  );

  app.post(
    "/api/device/phone/sim/switch",
    express.json({ limit: "4kb" }),
    async (req, res) => {
      const transportId = String(req.body?.transportId ?? "").trim();
      const expectedIccid = String(req.body?.expectedIccid ?? "").trim();
      const targetLabel = String(req.body?.targetLabel ?? "").trim();
      const slot = Number.parseInt(String(req.body?.slot ?? "1"), 10);
      const timeoutMs = Number.parseInt(String(req.body?.timeoutMs ?? "45000"), 10);

      try {
        if (!bridgeManager) {
          throw new Error("当前服务未启用 PhoneBridge 实时桥接，无法执行远程切卡");
        }
        if (!/^[0-9]{18,22}$/.test(expectedIccid)) {
          throw new Error("请提供合法的 18–22 位目标 ICCID");
        }
        if (!Number.isFinite(slot) || slot < 0 || slot > 1) {
          throw new Error("无效的 SIM 卡槽");
        }
        const safeSlot = slot;
        const safeTimeout =
          Number.isFinite(timeoutMs) && timeoutMs >= 5000 && timeoutMs <= 60_000
            ? timeoutMs
            : 45_000;

        const session = await bridgeManager.ensure(transportId);
        const key = session.transportId;

        if (activeSwitches.has(key)) {
          throw new Error("当前设备正在切卡中，请等待本次切卡完成");
        }
        const prev = lastSwitchAt.get(key) ?? 0;
        const remainMs = SWITCH_COOLDOWN_MS - (Date.now() - prev);
        if (remainMs > 0) {
          throw new Error(
            `切卡冷却中，请等待 ${Math.ceil(remainMs / 1000)} 秒后再试（避免 BeeSIM STK 卡死）`,
          );
        }

        activeSwitches.add(key);
        lastSwitchAt.set(key, Date.now());
        try {
          const raw = await session.request(
            "switch_profile",
            {
              targetLabel: targetLabel || expectedIccid,
              expectedIccid,
              slot: safeSlot,
              timeoutMs: safeTimeout,
            },
            safeTimeout + 15_000,
          );
          const result: SwitchSimResult = {
            ok: Boolean(raw.accepted),
            matched: Boolean(raw.matched),
            slot: typeof raw.slot === "number" ? raw.slot : safeSlot,
            activeSubId: typeof raw.activeSubId === "number" ? raw.activeSubId : null,
            activeIccid: String(raw.activeIccid ?? ""),
            detail: String(raw.detail ?? ""),
            sims: Array.isArray(raw.sims) ? (raw.sims as SimCardInfo[]) : [],
          };
          res.json(result);
        } finally {
          lastSwitchAt.set(key, Date.now());
          activeSwitches.delete(key);
        }
      } catch (error) {
        res.status(400).json({
          message: error instanceof Error ? error.message : String(error),
        });
      }
    },
  );
}
