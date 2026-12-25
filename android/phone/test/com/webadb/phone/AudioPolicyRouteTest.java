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

        System.out.println("AudioPolicyRouteTest PASSED");
    }
}
