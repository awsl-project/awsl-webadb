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
        CameraServer.checkCameraSize(960, 1280);
        CameraServer.checkCameraSize(1280, 960);
        for (int[] size : new int[][] {{1, 720}, {960, 0}, {960, 721}, {1282, 720}, {960, 1282}}) {
            try {
                CameraServer.checkCameraSize(size[0], size[1]);
                throw new AssertionError("Invalid camera size accepted: " + Arrays.toString(size));
            } catch (IllegalArgumentException expected) {}
        }
        expect(960, 1280, new int[] { 810, 1080 });
        expect(720, 1280, new int[] { 606, 1080 });
        expect(1280, 1280, new int[] { 1080, 1080 });
        expect(2, 1280, new int[] { 2, 1080 });
        expect(960, 1080, null);
        expect(1280, 960, null);
        expect(1280, 720, null);
        expect(640, 480, null);
        byte[] unit = {0, 0, 0, 1, 0x67, 1, 2, 0, 0, 1, 0x68, 3, 0, 0, 0, 1, 0x65, 9, 9};
        byte[][] sets = VideoRenderer.parameterSets(unit);
        if (!Arrays.equals(sets[0], new byte[] {0, 0, 0, 1, 0x67, 1, 2})
                || !Arrays.equals(sets[1], new byte[] {0, 0, 0, 1, 0x68, 3}))
            throw new AssertionError("parameter sets " + Arrays.deepToString(sets));
        if (VideoRenderer.parameterSets(new byte[] {0, 0, 1, 0x41, 5})[0] != null)
            throw new AssertionError("delta frame has no SPS");
        if (DisplayEncoder.lacksParameters(unit)
                || !DisplayEncoder.lacksParameters(new byte[] {0, 0, 0, 1, 0x67, 1, 0, 0, 0, 1, 0x65, 9})
                || !DisplayEncoder.lacksParameters(new byte[] {0, 0, 0, 1, 0x68, 1, 0, 0, 0, 1, 0x65, 9})
                || !DisplayEncoder.lacksParameters(new byte[] {0, 0, 0, 1, 0x65, 9}))
            throw new AssertionError("A key frame needs both SPS and PPS");
        if (!Arrays.equals(DisplayEncoder.encodedSize(1080, 1920, 1920), new int[] {1080, 1920})
                || !Arrays.equals(DisplayEncoder.encodedSize(1081, 2403, 1080), new int[] {486, 1080}))
            throw new AssertionError("encoded size");
        TouchInput.Clock clock = new TouchInput.Clock();
        // The second packet is 40 ms late and the third arrives with it: both keep their own time.
        if (clock.place(true, 1000, 5000) != 5000 || clock.place(false, 1010, 5050) != 5010
                || clock.place(false, 1020, 5050) != 5020 || clock.place(false, 1030, 5025) != 5025
                || clock.place(false, 1030, 5025) != 5025 || clock.place(false, 1040, 5026) != 5026)
            throw new AssertionError("Touch times must follow the browser and never lie in the future");
        // Active panel rate: asleep, 60 Hz mode, 90 Hz, 120 Hz mode, faster than the cap.
        float[][] rates = {{0, 60}, {10, 60}, {60, 60}, {90, 90}, {120, 120}, {165, 120}, {Float.NaN, 60}};
        for (float[] rate : rates)
            if (CameraServer.displayRefreshRate(rate[0]) != rate[1])
                throw new AssertionError("refresh rate for a " + rate[0] + " Hz panel");
        if (DisplayEncoder.clampBitrate(1) != DisplayEncoder.MIN_BITRATE
                || DisplayEncoder.clampBitrate(Integer.MAX_VALUE) != DisplayEncoder.MAX_BITRATE)
            throw new AssertionError("encoder bitrate limits");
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
        int[] original = new int[149 * 145], sparse = original.clone();
        sparse[16 * 149 + 16] = 1;
        sparse[sparse.length - 1] = 1;
        int[] box = PreviewDelta.bounds(original, sparse, 149);
        PreviewDelta.Tiles tiles = PreviewDelta.tiles(original, sparse, 149, box);
        if (tiles == null || tiles.width != 16 || tiles.height != 32 || tiles.blocks.size() != 2
                || !Arrays.equals(tiles.blocks.get(0), new int[]{16, 16, 16, 16})
                || !Arrays.equals(tiles.blocks.get(1), new int[]{144, 144, 5, 1}))
            throw new AssertionError("Sparse tiles and edge padding");
        Arrays.fill(sparse, 1);
        if (PreviewDelta.tiles(original, sparse, 149, PreviewDelta.bounds(original, sparse, 149)) != null)
            throw new AssertionError("Dense changes should use the original rectangle");
        int[] blank = new int[576 * 576], scattered = blank.clone();
        for (int y = 0; y < 576; y += 64)
            for (int x = 0; x < 576; x += 64) scattered[y * 576 + x] = 1;
        if (PreviewDelta.tiles(blank, scattered, 576, PreviewDelta.bounds(blank, scattered, 576)) != null)
            throw new AssertionError("Bound the number of canvas draws");
        System.out.println("Camera dimensions, preview and microphone compatibility checks passed");
    }
}
