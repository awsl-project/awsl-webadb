package com.webadb.phone;

import java.util.UUID;

/** Signal-only state model. OFFHOOK never implies an answered call when precise signaling is active. */
final class CallState {
    int coarse;
    int ringing = -1;
    int foreground = -1;
    int background = -1;
    int disconnectCause = -1;
    int preciseDisconnectCause = -1;
    int subscriptionId = -1;
    int ringingSubId = -1;
    boolean precise;
    boolean observed;
    boolean pendingCoarseNumber;
    boolean ringingObservedByPrecise;
    String number = "";
    String callId = "";
    long at = System.currentTimeMillis();

    static String phase(int value) {
        switch (value) {
            case 0: return "idle";
            case 1: return "active";
            case 2: return "holding";
            case 3: return "dialing";
            case 4: return "alerting";
            case 5: return "incoming";
            case 6: return "waiting";
            case 7: return "disconnected";
            case 8: return "disconnecting";
            default: return "unknown";
        }
    }

    String phase() {
        if (!observed) {
            if (coarse == 0) return "idle";
            if (coarse == 1) return "incoming";
            if (coarse == 2) return "active";
            return "unknown";
        }
        if (ringing == 5 || ringing == 6) return phase(ringing);
        if (coarse == 1 && !ringingObservedByPrecise && !callId.isEmpty()) return "incoming";
        if (foreground > 0) return phase(foreground);
        if (background > 0) return phase(background);
        return foreground == 0 ? "idle" : "unknown";
    }

    boolean active() {
        return precise && observed ? foreground == 1 : coarse == 2;
    }

    void coarse(int value, String incoming) {
        boolean wasCoarseRinging = coarse == 1;
        boolean wasPreciseRinging = ringing == 5 || ringing == 6;
        coarse = value;
        if (value == 1) {
            if ((!wasCoarseRinging && !wasPreciseRinging) || callId.isEmpty()) {
                callId = UUID.randomUUID().toString();
                if (!wasPreciseRinging) {
                    ringingSubId = -1;
                    ringingObservedByPrecise = false;
                }
                number = "";
                pendingCoarseNumber = false;
            }
            if (incoming != null && !incoming.isEmpty()) {
                if (!incoming.equals(number)) {
                    pendingCoarseNumber = true;
                }
                number = incoming;
            }
        } else {
            // Whenever coarse explicitly observes ringing end (1 -> 0 or 1 -> 2),
            // immediately invalidate the ringing callId even if precise() is lagging.
            if (wasCoarseRinging || !wasPreciseRinging) {
                callId = "";
                ringingSubId = -1;
                pendingCoarseNumber = false;
                ringingObservedByPrecise = false;
            }
            if (value == 0 && (!observed || (foreground <= 0 && ringing <= 0 && background <= 0))) {
                number = "";
            }
        }
        at = System.currentTimeMillis();
    }

    void precise(int subId, int[] values) {
        boolean wasIdle = foreground <= 0 && ringing <= 0 && background <= 0;
        boolean wasPreciseRinging = ringing == 5 || ringing == 6;
        boolean wasWaiting = ringing == 6;
        boolean wasCoarseRinging = coarse == 1;
        ringing = values[0];
        foreground = values[1];
        background = values[2];
        observed = true;
        boolean nowIdle = foreground <= 0 && ringing <= 0 && background <= 0;
        boolean nowRinging = ringing == 5 || ringing == 6;
        if (wasIdle && !nowIdle) {
            disconnectCause = -1;
            preciseDisconnectCause = -1;
        }
        if (nowRinging) {
            boolean subChanged = subId > 0 && ringingSubId > 0 && subId != ringingSubId;
            if ((!wasPreciseRinging && !wasCoarseRinging) || callId.isEmpty() || subChanged) {
                callId = UUID.randomUUID().toString();
                if (!pendingCoarseNumber) number = "";
            }
            pendingCoarseNumber = false;
            ringingObservedByPrecise = true;
            if (subId > 0) ringingSubId = subId;
        } else {
            // Only clear callId/number if precise() actually observed this ringing episode
            // or coarse has already left ringing; otherwise a delayed non-ringing precise()
            // from the previous call would wipe a newly established coarse(1) incoming call.
            if (ringingObservedByPrecise || coarse != 1) {
                callId = "";
                ringingSubId = -1;
                pendingCoarseNumber = false;
                ringingObservedByPrecise = false;
                if (nowIdle || (wasWaiting && background <= 0)) {
                    number = "";
                }
            }
        }
        if (values[3] >= 0) disconnectCause = values[3];
        if (values[4] >= 0) preciseDisconnectCause = values[4];
        at = System.currentTimeMillis();
    }
}
