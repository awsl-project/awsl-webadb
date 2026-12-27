package com.webadb.phone;

import android.app.PendingIntent;
import android.content.ContentResolver;
import android.content.IntentFilter;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Looper;
import android.net.LocalServerSocket;
import android.net.LocalSocket;
import android.telecom.PhoneAccountHandle;
import android.telecom.TelecomManager;
import android.telephony.AccessNetworkConstants;
import android.telephony.CellSignalStrength;
import android.telephony.NetworkRegistrationInfo;
import android.telephony.PhoneStateListener;
import android.telephony.ServiceState;
import android.telephony.SignalStrength;
import android.telephony.SmsManager;
import android.telephony.SmsMessage;
import android.telephony.SubscriptionInfo;
import android.telephony.SubscriptionManager;
import android.telephony.TelephonyManager;
import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.EOFException;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * WebADB PhoneBridge: shell-privileged (uid=2000) telephony & SMS bridge over a framed LocalSocket.
 * Frame format (both directions): [1-byte type][4-byte big-endian length][payload]
 *   type 1 = UTF-8 JSON (requests / responses / real-time events)
 *   type 2 = raw 640-byte 20ms 16kHz/mono PCM16 cellular audio frame
 */
public final class PhoneBridge implements AutoCloseable {
    private static final int FRAME_JSON = 1;
    private static final int FRAME_PCM = 2;
    private static final int MAX_JSON_BYTES = 1024 * 1024;

    private final PhonePlatform platform;
    private final TelephonyManager phone;
    private final TelecomManager telecom;
    private final SubscriptionManager subscriptionManager;
    private final ScheduledExecutorService worker = Executors.newSingleThreadScheduledExecutor();
    private final Map<Integer, Object> preciseListeners = new ConcurrentHashMap<>();
    private final CallState signals = new CallState();
    private final Object audioLock = new Object();
    private final Object writeLock = new Object();
    private final AtomicBoolean closed = new AtomicBoolean();
    private final String sentAction = "webadb.phone.SENT." + UUID.randomUUID();
    private final String deliveredAction = "webadb.phone.DELIVERED." + UUID.randomUUID();

    private volatile DataOutputStream out;
    private volatile JSONObject call;
    private volatile JSONObject imsDisconnectCause;
    private volatile CallAudio audio;
    private volatile long lastSms;
    private boolean audioHadCall;

    private PhoneBridge() throws Exception {
        this.platform = new PhonePlatform();
        this.phone = platform.context.getSystemService(TelephonyManager.class);
        this.telecom = platform.context.getSystemService(TelecomManager.class);
        this.subscriptionManager = platform.context.getSystemService(SubscriptionManager.class);
        signals.coarse(currentCallState(), "");
        call = callSnapshot();
        try {
            lastSms = highestSms();
        } catch (Throwable ignored) {
            lastSms = 0;
        }
        try {
            IntentFilter incoming = new IntentFilter("android.provider.Telephony.SMS_RECEIVED");
            platform.receive(incoming, (intent, result) -> worker.schedule(this::pollSms, 300, TimeUnit.MILLISECONDS));
        } catch (Throwable ignored) {}
        if (phone != null) {
            try {
                listenForCalls();
            } catch (Throwable ignored) {}
        }
        syncPreciseListeners();
        worker.scheduleWithFixedDelay(this::pollSms, 2, 2, TimeUnit.SECONDS);
        worker.scheduleWithFixedDelay(this::emitAudioDiagnostics, 1, 1, TimeUnit.SECONDS);
    }

    @SuppressWarnings("deprecation")
    private int currentCallState() {
        if (phone == null) return TelephonyManager.CALL_STATE_IDLE;
        if (Build.VERSION.SDK_INT >= 31 && telecom != null) {
            try {
                return telecom.getCallState();
            } catch (LinkageError | SecurityException unavailable) {}
        }
        return phone.getCallState();
    }

    @SuppressWarnings("deprecation") // TelephonyCallback omits the incoming number.
    private void listenForCalls() {
        phone.listen(new PhoneStateListener() {
            @Override public void onCallStateChanged(int value, String number) {
                synchronized (signals) {
                    signals.coarse(value, number);
                    call = callSnapshot();
                }
                callChanged(true);
            }
        }, PhoneStateListener.LISTEN_CALL_STATE);
    }

    @SuppressWarnings("deprecation")
    private static boolean registered(NetworkRegistrationInfo info) {
        return Build.VERSION.SDK_INT >= 34 ? info.isNetworkRegistered() : info.isRegistered();
    }

    @SuppressWarnings("deprecation") // The shell bridge is not an InCallService.
    private void acceptRingingCall() {
        telecom.acceptRingingCall();
    }

    private static JSONObject json(Object... pairs) {
        JSONObject obj = new JSONObject();
        try {
            for (int i = 0; i < pairs.length; i += 2) {
                obj.put((String) pairs[i], pairs[i + 1] == null ? JSONObject.NULL : pairs[i + 1]);
            }
        } catch (JSONException e) {
            throw new IllegalArgumentException(e);
        }
        return obj;
    }

    private int defaultSubscriptionId(boolean voice) {
        if (subscriptionManager == null) return SubscriptionManager.INVALID_SUBSCRIPTION_ID;
        try {
            return voice ? SubscriptionManager.getDefaultVoiceSubscriptionId()
                : SubscriptionManager.getDefaultSmsSubscriptionId();
        } catch (RuntimeException | LinkageError unavailable) {
            return SubscriptionManager.INVALID_SUBSCRIPTION_ID;
        }
    }

    private synchronized void syncPreciseListeners() {
        if (subscriptionManager == null) return;
        Set<Integer> activeIds = new LinkedHashSet<>();
        try {
            List<SubscriptionInfo> active = subscriptionManager.getActiveSubscriptionInfoList();
            if (active != null) {
                for (SubscriptionInfo s : active) {
                    if (s.getSubscriptionId() > 0) activeIds.add(s.getSubscriptionId());
                }
            }
        } catch (Throwable ignored) {}
        if (activeIds.isEmpty()) {
            int defVoice = defaultSubscriptionId(true);
            if (defVoice > 0) activeIds.add(defVoice);
        }

        for (Integer subId : new ArrayList<>(preciseListeners.keySet())) {
            if (!activeIds.contains(subId)) {
                Object removed = preciseListeners.remove(subId);
                if (removed != null) platform.unlistenPreciseForSub(subId, removed);
            }
        }

        for (int subId : activeIds) {
            if (preciseListeners.containsKey(subId)) continue;
            try {
                final int listenSubId = subId;
                Object listener = platform.listenPreciseForSub(
                    listenSubId,
                    values -> {
                        boolean subLive = values[0] > 0 || values[1] > 0 || values[2] > 0;
                        synchronized (this) {
                            synchronized (signals) {
                                if (!subLive && signals.subscriptionId > 0 && signals.subscriptionId != listenSubId
                                    && (signals.foreground > 0 || signals.ringing > 0 || signals.background > 0)) {
                                    return;
                                }
                                if ((signals.foreground <= 0 && signals.ringing <= 0) && (values[0] > 0 || values[1] > 0)) {
                                    imsDisconnectCause = null;
                                }
                                if (subLive || signals.subscriptionId <= 0 || signals.subscriptionId == listenSubId) {
                                    signals.subscriptionId = listenSubId;
                                }
                                signals.precise(listenSubId, values);
                                call = callSnapshot();
                            }
                            emitEvent("call", call);
                        }
                        callChanged(false);
                    },
                    (cause, precise) -> {
                        synchronized (signals) {
                            if (signals.subscriptionId <= 0 || signals.subscriptionId == listenSubId) {
                                signals.subscriptionId = listenSubId;
                                signals.disconnectCause = cause;
                                signals.preciseDisconnectCause = precise;
                                signals.at = System.currentTimeMillis();
                                call = callSnapshot();
                            }
                        }
                        emitEvent("call", call);
                    },
                    reason -> {
                        synchronized (signals) {
                            if (signals.subscriptionId <= 0 || signals.subscriptionId == listenSubId) {
                                signals.subscriptionId = listenSubId;
                                imsDisconnectCause = json(
                                    "code", reason.getCode(),
                                    "extraCode", reason.getExtraCode(),
                                    "message", reason.getExtraMessage()
                                );
                                call = callSnapshot();
                            }
                        }
                        emitEvent("call", call);
                    }
                );
                preciseListeners.put(listenSubId, listener);
                synchronized (signals) {
                    signals.precise = true;
                    call = callSnapshot();
                }
            } catch (Throwable error) {
                System.err.println("Precise call signals unavailable for subId " + subId + ": " + error);
            }
        }
    }

    private JSONObject callSnapshot() {
        String phase = signals.phase();
        String coarse = signals.observed && !phase.equals("unknown")
            ? (phase.equals("incoming") || phase.equals("waiting")
                ? "ringing"
                : Arrays.asList("idle", "disconnected").contains(phase) ? "idle" : "offhook")
            : (signals.coarse == 0 ? "idle" : signals.coarse == 1 ? "ringing" : "offhook");
        return json(
            "state", coarse,
            "number", signals.number,
            "callId", signals.callId,
            "at", signals.at,
            "subscriptionId", signals.subscriptionId > 0 ? signals.subscriptionId : null,
            "phase", phase,
            "precise", signals.precise,
            "foreground", CallState.phase(signals.foreground),
            "background", CallState.phase(signals.background),
            "ringing", CallState.phase(signals.ringing),
            "disconnectCause", signals.disconnectCause < 0 ? null : signals.disconnectCause,
            "preciseDisconnectCause", signals.preciseDisconnectCause < 0 ? null : signals.preciseDisconnectCause,
            "imsDisconnectCause", imsDisconnectCause
        );
    }

    private void callChanged(boolean publish) {
        if (publish) emitEvent("call", call);
        boolean live = !Arrays.asList("idle", "unknown", "disconnected", "disconnecting").contains(call.optString("phase"))
            || !call.optString("state").equals("idle");
        boolean stop = false;
        synchronized (audioLock) {
            if (live && !audioHadCall) audioHadCall = true;
            if (!live && audioHadCall) {
                audioHadCall = false;
                stop = true;
            }
        }
        if (stop) stopAudio();
    }

    private void prepareAudio() throws Exception {
        synchronized (audioLock) {
            if (audio != null && audio.running) return;
            final CallAudio[] ref = new CallAudio[1];
            CallAudio stream = new CallAudio(
                platform.context,
                this::sendPcm,
                reason -> {
                    if (stopAudio(ref[0])) {
                        emitEvent("media", json("active", false, "error", reason));
                    }
                },
                signals::active
            );
            ref[0] = stream;
            audio = stream;
            try {
                stream.start();
            } catch (Exception error) {
                stopAudio(stream);
                throw error;
            }
        }
        emitEvent("media", json("active", true));
    }

    private void stopAudio() {
        stopAudio(null);
    }

    private boolean stopAudio(CallAudio expected) {
        CallAudio stream;
        synchronized (audioLock) {
            if (expected != null && audio != expected) return false;
            stream = audio;
            audio = null;
        }
        if (stream != null) {
            stream.stop();
            emitEvent("media", json("active", false));
            return true;
        }
        return false;
    }

    private void emitAudioDiagnostics() {
        CallAudio stream = audio;
        if (stream == null || !stream.running) return;
        double[] d = stream.counters.snapshot();
        emitEvent("media_diagnostics", json(
            "receivedFrames", (long) d[0],
            "receivedNonSilent", (long) d[1],
            "writtenFrames", (long) d[2],
            "writtenNonSilent", (long) d[3],
            "queueDrops", (long) d[4],
            "receivedLevel", d[5],
            "writtenLevel", d[6],
            "gate", stream.gate,
            "mode", stream.mode,
            "route", stream.route,
            "output", stream.output,
            "outputFlags", stream.outputFlags,
            "profileVerified", stream.profileVerified,
            "session", stream.sessionId,
            "txReopens", stream.txReopens
        ));
    }

    private void sendFrame(int type, byte[] payload) {
        DataOutputStream target = out;
        if (target == null) return;
        synchronized (writeLock) {
            try {
                target.writeByte(type);
                target.writeInt(payload.length);
                target.write(payload);
                target.flush();
            } catch (IOException ignored) {}
        }
    }

    private void sendJson(JSONObject message) {
        sendFrame(FRAME_JSON, message.toString().getBytes(StandardCharsets.UTF_8));
    }

    private void emitEvent(String event, JSONObject data) {
        sendJson(json("t", "event", "event", event, "data", data));
    }

    private void sendPcm(byte[] frame) {
        if (out != null && !call.optString("state").equals("idle")) {
            sendFrame(FRAME_PCM, frame);
        }
    }

    private long highestSms() throws Exception {
        Bundle query = new Bundle();
        query.putString(ContentResolver.QUERY_ARG_SQL_SORT_ORDER, "_id DESC LIMIT 1");
        return platform.queryProvider("sms", Uri.parse("content://sms"), new String[]{"_id"}, query,
            cursor -> cursor.moveToFirst() ? cursor.getLong(0) : 0L);
    }

    private JSONObject querySmsHistory(JSONObject args) throws Exception {
        int limit = Math.max(1, Math.min(200, args.optInt("limit", 80)));
        long before = args.has("beforeId") ? args.optLong("beforeId", Long.MAX_VALUE) : Long.MAX_VALUE;
        long after = args.has("afterId") ? args.optLong("afterId", 0) : 0;
        Bundle query = new Bundle();
        query.putString(ContentResolver.QUERY_ARG_SQL_SELECTION, "_id < ? AND _id > ?");
        query.putStringArray(ContentResolver.QUERY_ARG_SQL_SELECTION_ARGS,
            new String[]{Long.toString(before), Long.toString(after)});
        query.putString(ContentResolver.QUERY_ARG_SQL_SORT_ORDER,
            "_id " + (args.has("afterId") ? "ASC" : "DESC") + " LIMIT " + (limit + 1));
        String[] cols = {"_id", "thread_id", "address", "body", "date", "type", "sub_id", "read"};
        return platform.queryProvider("sms", Uri.parse("content://sms"), cols, query, cursor -> {
            JSONArray rows = new JSONArray();
            long next = 0;
            while (cursor.moveToNext()) {
                if (rows.length() == limit) {
                    next = rows.getJSONObject(rows.length() - 1).getLong("id");
                    break;
                }
                rows.put(json(
                    "id", cursor.getLong(0),
                    "threadId", cursor.isNull(1) ? 0 : cursor.getLong(1),
                    "number", cursor.isNull(2) ? "" : cursor.getString(2),
                    "body", cursor.isNull(3) ? "" : cursor.getString(3),
                    "date", cursor.getLong(4),
                    "type", cursor.getInt(5),
                    "subscriptionId", cursor.isNull(6) ? -1 : cursor.getInt(6),
                    "read", cursor.getInt(7) == 1
                ));
            }
            return json("messages", rows, "nextId", next);
        });
    }

    private JSONObject queryCallLogs(JSONObject args) throws Exception {
        int limit = Math.max(1, Math.min(200, args.optInt("limit", 60)));
        long before = args.has("beforeId") ? args.optLong("beforeId", Long.MAX_VALUE) : Long.MAX_VALUE;
        Bundle query = new Bundle();
        query.putString(ContentResolver.QUERY_ARG_SQL_SELECTION, "_id < ?");
        query.putStringArray(ContentResolver.QUERY_ARG_SQL_SELECTION_ARGS, new String[]{Long.toString(before)});
        query.putString(ContentResolver.QUERY_ARG_SQL_SORT_ORDER, "_id DESC LIMIT " + (limit + 1));
        String[] cols = {"_id", "number", "name", "date", "duration", "type", "subscription_id"};
        return platform.queryProvider("call_log", Uri.parse("content://call_log/calls"), cols, query, cursor -> {
            JSONArray rows = new JSONArray();
            long next = 0;
            while (cursor.moveToNext()) {
                if (rows.length() == limit) {
                    next = rows.getJSONObject(rows.length() - 1).getLong("id");
                    break;
                }
                String subStr = cursor.isNull(6) ? "" : cursor.getString(6);
                Integer subId = null;
                if (subStr != null && subStr.matches("\\d+")) {
                    try { subId = Integer.parseInt(subStr); } catch (NumberFormatException ignored) {}
                }
                rows.put(json(
                    "id", cursor.getLong(0),
                    "number", cursor.isNull(1) ? "" : cursor.getString(1),
                    "name", cursor.isNull(2) ? "" : cursor.getString(2),
                    "date", cursor.getLong(3),
                    "duration", Math.max(0, cursor.getInt(4)),
                    "type", cursor.getInt(5),
                    "subscriptionId", subId
                ));
            }
            return json("calls", rows, "nextId", next);
        });
    }

    private void pollSms() {
        try {
            for (int page = 0; page < 10; page++) {
                JSONObject result = querySmsHistory(json("afterId", lastSms, "limit", 50));
                JSONArray rows = result.getJSONArray("messages");
                for (int i = 0; i < rows.length(); i++) {
                    JSONObject row = rows.getJSONObject(i);
                    lastSms = Math.max(lastSms, row.getLong("id"));
                    emitEvent("sms", row);
                }
                if (result.getLong("nextId") == 0) break;
            }
        } catch (Throwable ignored) {}
    }

    private Map<Integer, PhoneAccountHandle> mapPhoneAccounts() {
        Map<Integer, PhoneAccountHandle> map = new HashMap<>();
        if (telecom == null || phone == null) return map;
        try {
            List<PhoneAccountHandle> handles = telecom.getCallCapablePhoneAccounts();
            if (handles == null) return map;
            for (PhoneAccountHandle handle : handles) {
                int mapped = -1;
                try { mapped = phone.getSubscriptionId(handle); } catch (Throwable ignored) {}
                if (mapped <= 0 && handle.getComponentName() != null
                    && handle.getComponentName().flattenToShortString().contains("TelephonyConnectionService")) {
                    try { mapped = Integer.parseInt(handle.getId()); } catch (NumberFormatException ignored) {}
                }
                if (mapped > 0) map.put(mapped, handle);
            }
        } catch (Throwable ignored) {}
        return map;
    }

    private static String serviceStateName(int state) {
        switch (state) {
            case ServiceState.STATE_IN_SERVICE: return "in_service";
            case ServiceState.STATE_OUT_OF_SERVICE: return "out_of_service";
            case ServiceState.STATE_EMERGENCY_ONLY: return "emergency_only";
            case ServiceState.STATE_POWER_OFF: return "power_off";
            default: return "unknown";
        }
    }

    private static String networkTypeName(int type) {
        switch (type) {
            case TelephonyManager.NETWORK_TYPE_NR: return "5G";
            case TelephonyManager.NETWORK_TYPE_LTE: return "4G";
            case TelephonyManager.NETWORK_TYPE_IWLAN: return "Wi-Fi";
            case TelephonyManager.NETWORK_TYPE_HSPAP:
            case TelephonyManager.NETWORK_TYPE_HSPA:
            case TelephonyManager.NETWORK_TYPE_UMTS: return "3G";
            case TelephonyManager.NETWORK_TYPE_EDGE:
            case TelephonyManager.NETWORK_TYPE_GPRS:
            case TelephonyManager.NETWORK_TYPE_GSM: return "2G";
            default: return type > 0 ? "NET_" + type : "UNKNOWN";
        }
    }

    private JSONArray subscriptions() {
        JSONArray list = new JSONArray();
        if (subscriptionManager == null || phone == null) return null;
        List<SubscriptionInfo> activeList;
        List<SubscriptionInfo> all;
        try {
            activeList = subscriptionManager.getActiveSubscriptionInfoList();
            all = platform.getAllSubscriptions(subscriptionManager);
        } catch (RuntimeException | LinkageError unavailable) {
            return null;
        }
        if (all.isEmpty()) return list;
        Set<Integer> activeIds = new HashSet<>();
        if (activeList != null) {
            for (SubscriptionInfo s : activeList) activeIds.add(s.getSubscriptionId());
        }
        Map<Integer, PhoneAccountHandle> accountMap = mapPhoneAccounts();
        Map<Integer, String> storedNumbers = new HashMap<>();
        for (SubscriptionInfo s : all) {
            try {
                @SuppressWarnings("deprecation")
                String n = s.getNumber();
                if (n != null && !n.trim().isEmpty()) storedNumbers.put(s.getSubscriptionId(), n.trim());
            } catch (Throwable ignored) {}
        }
        for (SubscriptionInfo s : all) {
            int subId = s.getSubscriptionId();
            boolean isActive = activeIds.contains(subId) && s.getSimSlotIndex() >= 0;
            String displayName = s.getDisplayName() != null ? s.getDisplayName().toString() : "";
            String carrierName = s.getCarrierName() != null ? s.getCarrierName().toString() : "";
            String iccid = s.getIccId() != null ? s.getIccId().trim() : "";
            Set<String> otherNumbers = new HashSet<>();
            for (Map.Entry<Integer, String> e : storedNumbers.entrySet()) {
                if (e.getKey() != subId) otherNumbers.add(e.getValue());
            }
            String[] numInfo = platform.readPhoneNumber(s, isActive, subscriptionManager, phone, otherNumbers);
            String serviceState = isActive ? "unknown" : "inactive";
            String networkType = "UNKNOWN";
            Boolean iwlanRegistered = isActive ? null : false;
            Integer signalLevel = null;
            Integer signalDbm = null;

            if (isActive) {
                TelephonyManager subTm = phone.createForSubscriptionId(subId);
                try {
                    ServiceState ss = subTm.getServiceState();
                    if (ss != null) {
                        serviceState = serviceStateName(ss.getState());
                        boolean foundIwlan = false;
                        int wwanTech = TelephonyManager.NETWORK_TYPE_UNKNOWN;
                        for (NetworkRegistrationInfo nri : ss.getNetworkRegistrationInfoList()) {
                            if (!registered(nri)) continue;
                            if (nri.getTransportType() == AccessNetworkConstants.TRANSPORT_TYPE_WLAN) {
                                foundIwlan = true;
                            }
                            if (nri.getTransportType() == AccessNetworkConstants.TRANSPORT_TYPE_WWAN
                                && nri.getAccessNetworkTechnology() > 0) {
                                wwanTech = nri.getAccessNetworkTechnology();
                            }
                        }
                        iwlanRegistered = foundIwlan;
                        networkType = wwanTech > 0 ? networkTypeName(wwanTech) : (foundIwlan ? "Wi-Fi" : "UNKNOWN");
                    }
                } catch (Throwable ignored) {}
                try {
                    SignalStrength sig = subTm.getSignalStrength();
                    if (sig != null) {
                        int lvl = sig.getLevel();
                        if (lvl >= 0 && lvl <= 4) signalLevel = lvl;
                        int bestDbm = Integer.MIN_VALUE;
                        for (CellSignalStrength css : sig.getCellSignalStrengths()) {
                            int d = css.getDbm();
                            if (d < 0 && d > -150 && d > bestDbm) bestDbm = d;
                        }
                        if (bestDbm != Integer.MIN_VALUE) signalDbm = bestDbm;
                    }
                } catch (Throwable ignored) {}
            }

            PhonePlatform.ImsStatus ims = platform.queryImsStatus(subId, isActive);
            PhoneAccountHandle handle = isActive ? accountMap.get(subId) : null;

            list.put(json(
                "id", subId,
                "slot", isActive ? s.getSimSlotIndex() : -1,
                "displayName", !displayName.isEmpty() ? displayName : (!carrierName.isEmpty() ? carrierName : ("SIM " + subId)),
                "carrierName", carrierName,
                "number", numInfo[0],
                "phoneNumberSource", numInfo[1],
                "iccid", iccid,
                "mcc", s.getMccString() != null ? s.getMccString() : "",
                "mnc", s.getMncString() != null ? s.getMncString() : "",
                "active", isActive,
                "phoneAccountReady", handle != null,
                "signalLevel", signalLevel,
                "signalDbm", signalDbm,
                "networkType", networkType,
                "serviceState", serviceState,
                "iwlanRegistered", iwlanRegistered,
                "imsRegistered", ims.imsRegistered,
                "imsRegistrationTech", ims.imsRegistrationTech,
                "wifiCallingEnabled", ims.wifiCallingEnabled,
                "wifiCallingRegistered", ims.wifiCallingRegistered
            ));
        }
        return list;
    }

    private PendingIntent smsReceipt(String action, String id, int part, int parts) throws Exception {
        return platform.receipt((intent, result) -> {
            int deliveryStatus = -1;
            if (intent != null && intent.hasExtra("pdu")) {
                try {
                    SmsMessage report = SmsMessage.createFromPdu(
                        intent.getByteArrayExtra("pdu"), intent.getStringExtra("format"));
                    if (report != null) deliveryStatus = report.getStatus();
                } catch (Exception ignored) {}
            }
            emitEvent("sms_status", json(
                "id", id,
                "part", part,
                "parts", parts,
                "resultCode", result,
                "deliveryStatus", deliveryStatus,
                "phase", action.equals(sentAction) ? "sent" : "delivered"
            ));
        });
    }

    static boolean canAcceptCall(String state, String currentCallId, String expectedCallId) {
        if (!"ringing".equals(state)) return false;
        String expected = expectedCallId == null ? "" : expectedCallId.trim();
        String current = currentCallId == null ? "" : currentCallId.trim();
        return !expected.isEmpty() && !current.isEmpty() && expected.equals(current);
    }

    private int requireActiveSubscription(JSONObject args) {
        int id = args.optInt("subscriptionId", -1);
        if (id <= 0 || subscriptionManager == null) throw new IllegalStateException("请先选择可用的 SIM 卡");
        SubscriptionInfo sim = subscriptionManager.getActiveSubscriptionInfo(id);
        if (sim == null || sim.getSimSlotIndex() < 0) {
            throw new IllegalStateException("所选 SIM 卡已不可用，请刷新后重新选择");
        }
        return id;
    }

    private JSONObject handleRequest(String id, String op, JSONObject args) throws Exception {
        if (op.equals("ping")) return json("pong", true, "deviceNowMs", System.currentTimeMillis());
        long expiresAt = args.optLong("expiresAt", 0L);
        if (expiresAt > 0 && System.currentTimeMillis() > expiresAt) {
            throw new IllegalStateException("请求已过期，已取消执行");
        }

        if (op.equals("status")) {
            syncPreciseListeners();
            if (phone != null) {
                int current = currentCallState();
                if (current != signals.coarse) {
                    synchronized (signals) {
                        signals.coarse(current, "");
                        call = callSnapshot();
                    }
                    callChanged(false);
                }
            }
            int defVoice = defaultSubscriptionId(true);
            int defSms = defaultSubscriptionId(false);
            boolean locked = platform.isDeviceLocked();
            return json(
                "manufacturer", Build.MANUFACTURER,
                "model", Build.MODEL,
                "androidVersion", Build.VERSION.RELEASE,
                "sdkVersion", Build.VERSION.SDK_INT,
                "call", call,
                "sims", subscriptions(),
                "battery", platform.queryBattery(),
                "defaultVoiceSubId", defVoice > 0 ? defVoice : null,
                "defaultSmsSubId", defSms > 0 ? defSms : null,
                "mediaActive", audio != null && audio.running,
                "switchCapability", json(
                    "method", "stk_ui",
                    "available", !locked,
                    "locked", locked,
                    "reason", locked
                        ? "设备已设置密码锁屏，请先解锁或关闭锁屏密码后再切卡"
                        : "支持受保护 STK 界面远程切卡"
                )
            );
        }

        if (op.equals("history")) return querySmsHistory(args);
        if (op.equals("calls")) return queryCallLogs(args);

        if (op.equals("media_prepare") || op.equals("media_start")) {
            syncPreciseListeners();
            prepareAudio();
            return json("accepted", true);
        }

        if (op.equals("media_stop")) {
            stopAudio();
            return json("accepted", true);
        }

        if (op.equals("switch_profile")) {
            if (!call.optString("state").equals("idle")) {
                throw new IllegalStateException("通话进行中，禁止切换 SIM 配置");
            }
            String expectedIccid = args.optString("expectedIccid", "").trim();
            if (!expectedIccid.matches("[0-9]{18,22}")) {
                throw new IllegalArgumentException("切卡必须提供合法的 18–22 位目标 ICCID");
            }
            String targetLabel = args.optString("targetLabel", "").trim();
            if (targetLabel.isEmpty()) targetLabel = expectedIccid;
            int slot = Math.max(0, Math.min(1, args.optInt("slot", 1)));
            long timeoutMs = Math.max(5000, Math.min(60000, args.optLong("timeoutMs", 45000)));
            long deadline = System.currentTimeMillis() + timeoutMs;

            int currentSlotSubId = -1;
            List<SubscriptionInfo> preActive = subscriptionManager.getActiveSubscriptionInfoList();
            if (preActive != null) {
                for (SubscriptionInfo s : preActive) {
                    if (s.getSimSlotIndex() == slot && s.getSubscriptionId() > 0) {
                        currentSlotSubId = s.getSubscriptionId();
                        break;
                    }
                }
            }

            boolean wasAirplaneOn = platform.isAirplaneModeOn();
            boolean tempDisabledAirplane = false;
            try {
                if (wasAirplaneOn) {
                    platform.setAirplaneMode(false);
                    tempDisabledAirplane = true;
                    Thread.sleep(3000);
                }

                String detail = StkProfileSwitcher.switchProfile(
                    platform,
                    targetLabel,
                    expectedIccid,
                    slot,
                    currentSlotSubId,
                    deadline,
                    () -> call.optString("state").equals("idle")
                );
                boolean matched = false;
                int activeSubId = -1;
                String activeIccid = "";
                while (System.currentTimeMillis() < deadline) {
                    Thread.sleep(1000);
                    List<SubscriptionInfo> active = subscriptionManager.getActiveSubscriptionInfoList();
                    if (active != null) {
                        for (SubscriptionInfo s : active) {
                            if (s.getSimSlotIndex() == slot && s.getSubscriptionId() > 0) {
                                String curIccid = s.getIccId() != null ? s.getIccId().trim() : "";
                                activeSubId = s.getSubscriptionId();
                                activeIccid = curIccid;
                                if (expectedIccid.equals(curIccid)) {
                                    matched = true;
                                    break;
                                }
                            }
                        }
                    }
                    if (matched) break;
                }
                syncPreciseListeners();
                if (tempDisabledAirplane) {
                    tempDisabledAirplane = false;
                    worker.schedule(() -> {
                        try { platform.setAirplaneMode(true); } catch (Throwable ignored) {}
                    }, 2, TimeUnit.SECONDS);
                }
                return json(
                    "accepted", true,
                    "matched", matched,
                    "slot", slot,
                    "activeSubId", activeSubId > 0 ? activeSubId : null,
                    "activeIccid", activeIccid,
                    "detail", detail,
                    "sims", subscriptions()
                );
            } finally {
                if (tempDisabledAirplane) {
                    try { platform.setAirplaneMode(true); } catch (Throwable ignored) {}
                }
            }
        }

        if (op.equals("send")) {
            String number = args.getString("number").trim();
            String body = args.getString("body");
            if (body.trim().isEmpty()) throw new IllegalArgumentException("短信内容不能为空");
            int subId = requireActiveSubscription(args);
            SmsManager smsManager;
            if (Build.VERSION.SDK_INT >= 31) {
                smsManager = platform.context.getSystemService(SmsManager.class).createForSubscriptionId(subId);
            } else {
                @SuppressWarnings("deprecation")
                SmsManager legacy = SmsManager.getSmsManagerForSubscriptionId(subId);
                smsManager = legacy;
            }
            ArrayList<String> parts = smsManager.divideMessage(body);
            ArrayList<PendingIntent> sent = new ArrayList<>();
            ArrayList<PendingIntent> delivered = new ArrayList<>();
            for (int i = 0; i < parts.size(); i++) {
                sent.add(smsReceipt(sentAction, id, i, parts.size()));
                delivered.add(smsReceipt(deliveredAction, id, i, parts.size()));
            }
            smsManager.sendMultipartTextMessage(number, null, parts, sent, delivered);
            return json("accepted", true, "requestId", id, "parts", parts.size(), "subscriptionId", subId, "mode", "direct");
        }

        if (op.equals("dial")) {
            if (!call.optString("state").equals("idle")) throw new IllegalStateException("当前已有通话进行中");
            syncPreciseListeners();
            String number = args.getString("number").trim();
            Bundle extras = new Bundle();
            int subId = requireActiveSubscription(args);
            PhoneAccountHandle handle = mapPhoneAccounts().get(subId);
            if (handle == null) {
                throw new IllegalStateException("未找到 subId=" + subId + " 对应的通话账号，禁止回退到其他 SIM 卡拨号");
            }
            extras.putParcelable(TelecomManager.EXTRA_PHONE_ACCOUNT_HANDLE, handle);
            synchronized (signals) {
                signals.number = number;
                signals.subscriptionId = subId;
                call = callSnapshot();
            }
            telecom.placeCall(Uri.fromParts("tel", number, null), extras);
            return json("accepted", true, "subscriptionId", subId);
        }

        if (op.equals("answer")) {
            String state = call.optString("state", "");
            if (!"ringing".equals(state)) throw new IllegalStateException("当前没有振铃来电");
            String expectedCallId = args.optString("callId", "").trim();
            String currentCallId = call.optString("callId", "").trim();
            if (!canAcceptCall(state, currentCallId, expectedCallId)) {
                throw new IllegalStateException("来电标识缺失或已变更，已取消接听");
            }
            acceptRingingCall();
            return json("accepted", true);
        }

        if (op.equals("hangup")) {
            stopAudio();
            @SuppressWarnings("deprecation")
            boolean ended = telecom.endCall();
            return json("accepted", ended);
        }

        throw new IllegalArgumentException("未知命令: " + op);
    }

    private void serve(LocalSocket socket) throws Exception {
        DataInputStream input = new DataInputStream(socket.getInputStream());
        this.out = new DataOutputStream(socket.getOutputStream());
        emitEvent("ready", json("precise", signals.precise, "sdk", Build.VERSION.SDK_INT, "deviceNowMs", System.currentTimeMillis()));
        while (!closed.get()) {
            int type;
            try {
                type = input.readUnsignedByte();
            } catch (EOFException eof) {
                break;
            }
            int length = input.readInt();
            if (type == FRAME_PCM) {
                if (length <= 0 || length > 4096) throw new IOException("Invalid PCM frame length: " + length);
                byte[] pcm = new byte[length];
                input.readFully(pcm);
                CallAudio stream = audio;
                if (stream != null && stream.running && length == 640) {
                    stream.accept(pcm);
                }
            } else if (type == FRAME_JSON) {
                if (length <= 0 || length > MAX_JSON_BYTES) throw new IOException("Invalid JSON frame length: " + length);
                byte[] bytes = new byte[length];
                input.readFully(bytes);
                JSONObject req = new JSONObject(new String(bytes, StandardCharsets.UTF_8));
                String id = req.optString("id", "");
                String op = req.optString("op", "");
                JSONObject args = req.optJSONObject("args");
                if (args == null) args = new JSONObject();
                try {
                    JSONObject data = handleRequest(id, op, args);
                    sendJson(json("t", "response", "id", id, "ok", true, "data", data));
                } catch (Throwable error) {
                    Throwable cause = error;
                    while (cause.getCause() != null) cause = cause.getCause();
                    String msg = cause.getMessage() != null ? cause.getMessage() : cause.toString();
                    sendJson(json("t", "response", "id", id, "ok", false, "error", msg));
                }
            } else {
                throw new IOException("Unknown frame type: " + type);
            }
        }
    }

    @Override public void close() {
        if (!closed.compareAndSet(false, true)) return;
        stopAudio();
        worker.shutdownNow();
        for (Map.Entry<Integer, Object> entry : preciseListeners.entrySet()) {
            platform.unlistenPreciseForSub(entry.getKey(), entry.getValue());
        }
        preciseListeners.clear();
        out = null;
    }

    public static void main(String[] args) throws Exception {
        if (args.length != 1 || !args[0].matches("webadb-phone-[a-f0-9-]{36}")) {
            throw new IllegalArgumentException("Invalid phone bridge socket name");
        }
        String socketName = args[0];
        PhoneBridge bridge = new PhoneBridge();
        Runtime.getRuntime().addShutdownHook(new Thread(bridge::close, "webadb-phone-cleanup"));
        new Thread(() -> {
            try (LocalServerSocket listener = new LocalServerSocket(socketName)) {
                System.out.println("WEBADB_PHONE_LISTENING");
                Thread watchdog = new Thread(() -> {
                    try { Thread.sleep(20_000); listener.close(); } catch (Exception ignored) {}
                });
                watchdog.setDaemon(true);
                watchdog.start();
                try (LocalSocket socket = listener.accept()) {
                    bridge.serve(socket);
                }
            } catch (Throwable error) {
                error.printStackTrace();
            } finally {
                bridge.close();
                System.exit(0);
            }
        }, "webadb-phone-io").start();
        Looper.loop();
    }
}
