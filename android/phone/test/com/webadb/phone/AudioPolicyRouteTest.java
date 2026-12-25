package com.webadb.phone;

public final class AudioPolicyRouteTest {
    private static void assertTrue(boolean cond, String msg) {
        if (!cond) throw new AssertionError(msg);
    }

    public static void main(String[] args) {
        String dumpV12 = String.join("\n",
            "- Output 13 dump:",
            " Flags 00010000",
            " Devices: {type:0x10000, address:}",
            " AudioTrack Clients:",
            "  Client 0:",
            "   Session Id: 42",
            "   - State: Active",
            " AudioTrack active"
        );
        AudioPolicyRoute r12 = AudioPolicyRoute.find(dumpV12, 42);
        assertTrue(r12.output == 13, "Expected output 13, got " + r12.output);
        assertTrue(r12.injectable(), "Expected v12 route injectable");

        String dumpV13 = String.join("\n",
            "  1. Port ID: 9; I/O handle: 21; Latency: 20; 0x80000000 (AUDIO_OUTPUT_FLAG_INCALL_MUSIC)",
            "    Devices: AUDIO_DEVICE_OUT_TELEPHONY_TX",
            "    AudioTrack clients (1):",
            "      1. Port ID: 77; Session ID: 99; State: Active"
        );
        AudioPolicyRoute r13 = AudioPolicyRoute.find(dumpV13, 99);
        assertTrue(r13.output == 21, "Expected output 21, got " + r13.output);
        assertTrue(r13.injectable(), "Expected v13 route injectable");

        AudioPolicyRoute miss = AudioPolicyRoute.find(dumpV13, 100);
        assertTrue(!miss.injectable(), "Expected mismatched session not injectable");

        // CallState callId stability & dual-SIM isolation tests
        CallState cs = new CallState();
        // 1. precise() then coarse(1) on same call must keep the same callId
        cs.precise(1, new int[]{5, 0, 0, -1, -1});
        String idA = cs.callId;
        assertTrue(!idA.isEmpty(), "Expected callId on incoming precise");
        cs.coarse(1, "+8613800138000");
        assertTrue(idA.equals(cs.callId), "coarse(1) after precise() must reuse callId");

        // 2. Interleaved SIM 2 ringing before SIM 1 idle must generate a new callId
        cs.precise(2, new int[]{5, 0, 0, -1, -1});
        String idB = cs.callId;
        assertTrue(!idB.isEmpty() && !idB.equals(idA), "Different SIM ringing must generate new callId");

        // 3. Returning to idle clears callId, then coarse(1) followed by precise() reuses callId
        cs.precise(2, new int[]{0, 0, 0, -1, -1});
        assertTrue(cs.callId.isEmpty(), "Idle must clear callId");
        cs.coarse(1, "+8613900139000");
        String idC = cs.callId;
        assertTrue(!idC.isEmpty(), "coarse(1) must create callId when empty");
        cs.precise(1, new int[]{5, 0, 0, -1, -1});
        assertTrue(idC.equals(cs.callId), "precise() after coarse(1) on same call must reuse callId");

        // 4. Same-SIM consecutive call-waiting while foreground call stays active (coarse B before precise B)
        CallState cw = new CallState();
        int[] active = {0, 1, 0, -1, -1};
        int[] waiting = {6, 1, 0, -1, -1};
        cw.precise(1, active);
        cw.coarse(2, "");
        cw.precise(1, waiting);
        cw.coarse(1, "11111");
        String waitIdA = cw.callId;
        assertTrue(!waitIdA.isEmpty(), "Waiting call A must have callId");
        cw.precise(1, active);
        assertTrue(cw.callId.isEmpty(), "Ending waiting call A must invalidate callId while foreground is active");
        cw.coarse(2, "");
        cw.coarse(1, "22222");
        String waitIdBCoarse = cw.callId;
        assertTrue(!waitIdBCoarse.isEmpty() && !waitIdA.equals(waitIdBCoarse), "Waiting call B must get new callId");
        cw.precise(1, waiting);
        assertTrue(waitIdBCoarse.equals(cw.callId), "precise() for waiting call B must reuse B's callId");

        // 5. Coarse-only 2 -> 1 -> 2 -> 1 must generate distinct callIds
        CallState co = new CallState();
        co.coarse(2, "");
        co.coarse(1, "11111");
        String coA = co.callId;
        co.coarse(2, "");
        assertTrue(co.callId.isEmpty(), "Coarse offhook after ringing must clear callId");
        co.coarse(1, "22222");
        assertTrue(!co.callId.isEmpty() && !coA.equals(co.callId), "Second coarse ring must get new callId");

        // 6. Lagging precise callback: coarse(2) ends A and coarse(1, B) arrives before precise() catches up
        CallState lag = new CallState();
        lag.precise(1, active);
        lag.coarse(2, "");
        lag.precise(1, waiting);
        lag.coarse(1, "11111");
        String lagIdA = lag.callId;
        lag.coarse(2, "");
        assertTrue(lag.callId.isEmpty(), "coarse(2) ending ring must immediately invalidate callId even if precise lags");
        assertTrue(!PhoneBridge.canAcceptCall("ringing", lag.callId, lagIdA), "Old callId A must be rejected on intermediate snapshot");
        assertTrue(!PhoneBridge.canAcceptCall("ringing", lag.callId, ""), "Empty callId must be rejected on intermediate snapshot");
        lag.coarse(1, "22222");
        assertTrue(!lag.callId.isEmpty() && !lagIdA.equals(lag.callId), "coarse(1, 22222) after coarse(2) must immediately get new callId");
        assertTrue(!PhoneBridge.canAcceptCall("ringing", lag.callId, ""), "Delayed empty callId request must NOT accept call B");
        assertTrue(!PhoneBridge.canAcceptCall("ringing", lag.callId, lagIdA), "Delayed callId A request must NOT accept call B");
        assertTrue(PhoneBridge.canAcceptCall("ringing", lag.callId, lag.callId), "Matching callId B must be accepted");

        // 7. Dual-SIM switch must preserve newly received coarse number for SIM 2
        CallState dualNum = new CallState();
        dualNum.precise(1, new int[]{5, 0, 0, -1, -1});
        dualNum.coarse(1, "22222");
        dualNum.precise(2, new int[]{5, 0, 0, -1, -1});
        assertTrue("22222".equals(dualNum.number), "subChanged must not wipe newly arrived coarse number");

        // 8. Delayed non-ringing precise() from previous call A must not wipe new coarse(1, B) callId/number
        CallState delayedIdle = new CallState();
        int[] idle = {0, 0, 0, -1, -1};
        delayedIdle.precise(1, active);
        delayedIdle.coarse(2, "");
        delayedIdle.coarse(1, "33333");
        String idBDelayed = delayedIdle.callId;
        assertTrue(!idBDelayed.isEmpty(), "coarse(1, B) must allocate callId");
        // Call A's delayed precise(IDLE) arrives before B's precise(INCOMING)
        delayedIdle.precise(1, idle);
        assertTrue(idBDelayed.equals(delayedIdle.callId), "Delayed precise(IDLE) from A must NOT wipe B's callId");
        assertTrue("33333".equals(delayedIdle.number), "Delayed precise(IDLE) from A must NOT wipe B's number");
        // Now B's precise(INCOMING) arrives and reuses B's callId
        delayedIdle.precise(1, new int[]{5, 0, 0, -1, -1});
        assertTrue(idBDelayed.equals(delayedIdle.callId), "B's precise(INCOMING) must reuse B's callId");
        assertTrue("33333".equals(delayedIdle.number), "B's number must remain intact");
        // Once B's precise(IDLE) arrives, B's callId must be cleared even if coarse is still 1
        delayedIdle.precise(1, idle);
        assertTrue(delayedIdle.callId.isEmpty(), "B's own precise(IDLE) must clear B's callId");
        assertTrue(delayedIdle.number.isEmpty(), "B's own precise(IDLE) must clear B's number");

        System.out.println("AudioPolicyRouteTest PASSED");
    }
}
