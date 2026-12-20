package com.webadb.camera;

import java.util.Arrays;

public final class CameraPreviewTest {
    private static void expect(int width, int height, int[] expected) {
        int[] actual = CameraServer.legacyPreviewSize(width, height);
        if (!Arrays.equals(actual, expected))
            throw new AssertionError(width + "x" + height + ": " + Arrays.toString(actual));
    }

    private static void expectUids(int[] input, int[] expected) {
        int[] actual = MicrophoneInput.normalizeUids(input);
        if (!Arrays.equals(actual, expected))
            throw new AssertionError("uids " + Arrays.toString(input) + ": " + Arrays.toString(actual));
    }

    public static void main(String[] args) throws Exception {
        expect(960, 1280, new int[] { 810, 1080 });
        expect(720, 1280, new int[] { 606, 1080 });
        expect(1280, 1280, new int[] { 1080, 1080 });
        expect(2, 1280, new int[] { 2, 1080 });
        expect(960, 1080, null);
        expect(1280, 960, null);
        expect(1280, 720, null);
        expect(640, 480, null);
        expectUids(null, new int[0]);
        expectUids(new int[0], new int[0]);
        expectUids(new int[] { 10200, -1, 10100, 10200, 0 }, new int[] { 0, 10100, 10200 });
        MicrophoneInput.PendingAudio audio = new MicrophoneInput.PendingAudio();
        byte[] pcm = {1, 2, 3, 4};
        audio.send(pcm, (bytes, length) -> 2);
        Arrays.fill(pcm, (byte) 5);
        java.io.ByteArrayOutputStream output = new java.io.ByteArrayOutputStream();
        audio.send(pcm, (bytes, length) -> {
            output.write(bytes, 0, length);
            return length;
        });
        if (!Arrays.equals(output.toByteArray(), new byte[]{3, 4, 5, 5, 5, 5}))
            throw new AssertionError("Short microphone write");
        int[] base = new int[37 * 50], changed = base.clone();
        if (PreviewDelta.bounds(base, changed, 37) != null) throw new AssertionError("Idle frame");
        changed[17 * 37 + 20] = 1;
        if (!Arrays.equals(PreviewDelta.bounds(base, changed, 37), new int[]{16, 16, 16, 16}))
            throw new AssertionError("JPEG block alignment");
        changed[changed.length - 1] = 1;
        if (!Arrays.equals(PreviewDelta.bounds(base, changed, 37), new int[]{16, 16, 21, 34}))
            throw new AssertionError("Partial edge block");
        System.out.println("Camera preview and microphone compatibility: 15 cases passed");
    }
}
