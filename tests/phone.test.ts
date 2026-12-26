import { describe, expect, test } from "bun:test";
import {
  callPhaseLabel,
  extractVerificationCode,
  formatCallDuration,
  isValidDialNumber,
  isValidSmsNumber,
  parseCallLog,
  parseContentQueryRows,
  parseServiceCallParcelOk,
  parseSmsMessages,
  parseSubscriptions,
  parseTelephonyRegistry,
} from "../src/shared/phone";

describe("shared/phone parsers", () => {
  test("parseContentQueryRows preserves commas, equals signs, and multiline SMS bodies", () => {
    const output = [
      "Row: 0 _id=101, thread_id=5, address=10086, body=【测试】您好，您的验证码=482910，有效期5分钟。",
      "附注, date=999, type=2 请勿泄露给他人，如有疑问请致电10086。, date=1735100000000, type=1, sub_id=2, read=1",
      "Row: 1 _id=100, thread_id=5, address=+8613800138000, body=NULL, date=1735090000000, type=2, sub_id=1, read=1",
    ].join("\n");

    const rows = parseContentQueryRows(
      output,
      ["_id", "thread_id", "address", "body", "date", "type", "sub_id", "read"],
      "body",
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]!._id).toBe("101");
    expect(rows[0]!.body).toContain("验证码=482910");
    expect(rows[0]!.body).toContain("date=999, type=2");
    expect(rows[0]!.date).toBe("1735100000000");
    expect(rows[1]!.body).toBe("");

    const sms = parseSmsMessages(output);
    expect(sms).toHaveLength(2);
    expect(sms[0]!.id).toBe(101);
    expect(sms[0]!.subscriptionId).toBe(2);
    expect(sms[0]!.read).toBe(true);
    expect(sms[1]!.type).toBe(2);
  });

  test("parseCallLog parses incoming, outgoing, and missed records", () => {
    const output = [
      "Row: 0 _id=42, number=+8613900139000, name=Alice, date=1735100200000, duration=75, type=1, subscription_id=2",
      "Row: 1 _id=41, number=10010, name=NULL, date=1735100100000, duration=0, type=3, subscription_id=NULL",
    ].join("\n");

    const calls = parseCallLog(output);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual({
      id: 42,
      number: "+8613900139000",
      name: "Alice",
      date: 1735100200000,
      duration: 75,
      type: 1,
      subscriptionId: 2,
    });
    expect(calls[1]!.name).toBe("");
    expect(calls[1]!.subscriptionId).toBeNull();
  });

  test("parseTelephonyRegistry prefers active/ringing SIM slot and extracts signal", () => {
    const dump = `
Phone Id=0
  mCallState=0
  mCallIncomingNumber=
  mServiceState={mVoiceRegState=0(IN_SERVICE), accessNetworkTechnology=LTE}
  mSignalStrength=SignalStrength:{level=3, rsrp=-95}
Phone Id=1
  mCallState=1
  mCallIncomingNumber=+8613800138000
  mServiceState={mVoiceRegState=0(IN_SERVICE), accessNetworkTechnology=NR}
  mSignalStrength=SignalStrength:{level=4, ssRsrp=-82}
`;
    const { call, signalBySlot } = parseTelephonyRegistry(dump, 123456);
    expect(call.state).toBe("ringing");
    expect(call.number).toBe("+8613800138000");
    expect(call.simSlot).toBe(1);
    expect(signalBySlot.get(0)).toEqual({
      level: 3,
      dbm: -95,
      networkType: "4G",
      serviceState: "in_service",
    });
    expect(signalBySlot.get(1)).toEqual({
      level: 4,
      dbm: -82,
      networkType: "5G",
      serviceState: "in_service",
    });
  });

  test("parseTelephonyRegistry clears caller number when dual-SIM ringing slot has hidden or null number", () => {
    const dumpSlot0ActiveSlot1Hidden = `
Phone Id=0
  mCallState=2
  mCallIncomingNumber=11111
Phone Id=1
  mCallState=1
  mCallIncomingNumber=
`;
    const r1 = parseTelephonyRegistry(dumpSlot0ActiveSlot1Hidden, 123);
    expect(r1.call.state).toBe("ringing");
    expect(r1.call.simSlot).toBe(1);
    expect(r1.call.number).toBe("");

    const dumpSlot0HiddenSlot1Active = `
Phone Id=0
  mCallState=1
  mCallIncomingNumber=null
Phone Id=1
  mCallState=2
  mCallIncomingNumber=11111
`;
    const r2 = parseTelephonyRegistry(dumpSlot0HiddenSlot1Active, 123);
    expect(r2.call.state).toBe("ringing");
    expect(r2.call.simSlot).toBe(0);
    expect(r2.call.number).toBe("");
  });

  test("parseSubscriptions extracts active SIMs and default sub IDs", () => {
    const dump = `
defaultVoiceSubId=2
defaultSmsSubId=1
Active sub info list:
  {id=1, iccId=89860012345678901234, simSlotIndex=0, displayName=China Mobile, carrierName=CMCC, number=+8613800138000, mcc=460, mnc=00}
  {id=2, iccId=89440098765432109876, simSlotIndex=1, displayName=VOXI, carrierName=Vodafone UK, number=null, mcc=234, mnc=15}
`;
    const { sims, defaultVoiceSubId, defaultSmsSubId } = parseSubscriptions(dump);
    expect(defaultVoiceSubId).toBe(2);
    expect(defaultSmsSubId).toBe(1);
    expect(sims).toHaveLength(2);
    expect(sims[0]!.displayName).toBe("China Mobile");
    expect(sims[0]!.number).toBe("+8613800138000");
    expect(sims[1]!.displayName).toBe("VOXI");
    expect(sims[1]!.number).toBe("");
    expect(sims[1]!.slot).toBe(1);
  });

  test("parseSubscriptions reads bracketed Android subscriptions without mixing slots", () => {
    const { sims } = parseSubscriptions(
      "[SubscriptionInfoInternal: id=2 iccId=[hidden] simSlotIndex=1 displayName=SIM B] " +
      "[SubscriptionInfo: id=3 displayName=Old simSlotIndex=-1]",
    );
    expect(sims.map(s => [s.id, s.slot, s.displayName, s.active])).toEqual([
      [2, 1, "SIM B", true],
      [3, -1, "Old", false],
    ]);
  });

  test("parseServiceCallParcelOk distinguishes success from binder errors", () => {
    expect(parseServiceCallParcelOk("Result: Parcel(00000000    '....')").ok).toBe(true);
    expect(
      parseServiceCallParcelOk("Result: Parcel(ffffffe0 ... SecurityException: requires SEND_SMS)").ok,
    ).toBe(false);
    expect(parseServiceCallParcelOk("").ok).toBe(false);
  });

  test("extractVerificationCode matches OTP codes and ignores plain numbers", () => {
    expect(extractVerificationCode("【某平台】您的验证码为 839201，5分钟内有效")).toBe("839201");
    expect(extractVerificationCode("Your verification code is 4920")).toBe("4920");
    expect(extractVerificationCode("您尾号 8821 的银行卡消费 128.00 元")).toBeNull();
  });

  test("number validators and duration formatter", () => {
    expect(isValidDialNumber("+86 138-0013-8000")).toBe(true);
    expect(isValidDialNumber("*#06#")).toBe(true);
    expect(isValidDialNumber("abc")).toBe(false);
    expect(isValidSmsNumber("10086")).toBe(true);
    expect(isValidSmsNumber("12")).toBe(false);
    expect(formatCallDuration(0)).toBe("未接通");
    expect(formatCallDuration(45)).toBe("45秒");
    expect(formatCallDuration(125)).toBe("2分5秒");
    expect(
      callPhaseLabel({
        state: "offhook",
        phase: "alerting",
        number: "10086",
        simSlot: 0,
        subscriptionId: 1,
        at: 0,
      }),
    ).toBe("对方响铃中");
    expect(
      callPhaseLabel({
        state: "offhook",
        phase: "active",
        number: "10086",
        simSlot: 0,
        subscriptionId: 1,
        at: 0,
      }),
    ).toBe("已接通");
  });
});
