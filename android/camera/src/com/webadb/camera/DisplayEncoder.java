package com.webadb.camera;

import android.hardware.display.VirtualDisplay;
import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaFormat;
import android.net.LocalServerSocket;
import android.net.LocalSocket;
import android.net.LocalSocketAddress;
import android.os.Bundle;
import android.view.Surface;
import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.IOException;
import java.io.BufferedOutputStream;
import java.nio.ByteBuffer;

/**
 * Mirrors one app display into a hardware H.264 encoder and writes the access units to its own
 * socket, so video never waits behind commands. The peer can change the bitrate or ask for a key
 * frame at any time, which is what WebRTC congestion control needs.
 *
 * Output packets: [u8 key][i64 presentation time in us][i32 length][Annex B bytes].
 * Input commands: [u8 command][i32 value]; 1 = bitrate in bps, 2 = key frame, 3 = longest side.
 */
final class DisplayEncoder implements AutoCloseable {
    static final int COMMAND_BITRATE = 1;
    static final int COMMAND_KEY_FRAME = 2;
    static final int COMMAND_MAX_SIDE = 3;
    static final int MIN_BITRATE = 200_000;
    static final int MAX_BITRATE = 20_000_000;
    private static final int CONNECT_TIMEOUT_MS = 10_000;

    /** Creates a display that copies the app display into a surface. */
    interface Mirror { VirtualDisplay create(int width, int height, Surface surface); }

    private final Mirror mirrors;
    private final String socketName;
    private final LocalServerSocket listener;
    private final int displayId;
    private final int sourceWidth;
    private final int sourceHeight;
    private int[] size;
    private int bitrate;
    private MediaCodec encoder;
    private volatile boolean resized;
    private final Runnable onClosed;
    private LocalSocket client;
    private boolean closed;

    DisplayEncoder(int displayId, int width, int height, int maxSide, int bitrate, String socketName, Mirror mirrors, Runnable onClosed)
            throws IOException {
        this.displayId = displayId;
        sourceWidth = width;
        sourceHeight = height;
        size = encodedSize(width, height, maxSide);
        this.bitrate = clampBitrate(bitrate);
        this.socketName = socketName;
        this.mirrors = mirrors;
        this.onClosed = onClosed;
        listener = new LocalServerSocket(socketName);
        new Thread(this::run, "webadb-display-encoder").start();
        Thread timeout = new Thread(() -> {
            try { Thread.sleep(CONNECT_TIMEOUT_MS); } catch (InterruptedException ignored) {}
            boolean unused;
            synchronized (this) { unused = client == null; }
            if (unused) close();
        }, "webadb-display-encoder-timeout");
        timeout.setDaemon(true);
        timeout.start();
    }

    int displayId() { return displayId; }

    static int clampBitrate(int value) {
        return Math.max(MIN_BITRATE, Math.min(MAX_BITRATE, value));
    }

    /** Fits a display into the size limit, keeping the shape and the even sizes encoders need. */
    static int[] encodedSize(int width, int height, int maxSide) {
        float scale = Math.min(1f, (float) maxSide / Math.max(width, height));
        return new int[] {Math.max(2, Math.round(width * scale) & ~1), Math.max(2, Math.round(height * scale) & ~1)};
    }

    static boolean lacksParameters(byte[] unit) {
        byte[][] sets = VideoRenderer.parameterSets(unit);
        return sets[0] == null || sets[1] == null;
    }

    static boolean validMaxSide(int value) { return value >= 320 && value <= 2560; }

    private MediaFormat format(boolean baseline) {
        MediaFormat format = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, size[0], size[1]);
        format.setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface);
        format.setInteger(MediaFormat.KEY_BIT_RATE, bitrate);
        format.setInteger(MediaFormat.KEY_BITRATE_MODE, MediaCodecInfo.EncoderCapabilities.BITRATE_MODE_CBR);
        format.setInteger(MediaFormat.KEY_FRAME_RATE, 60);
        // The viewer asks for key frames when it needs one.
        format.setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 3600);
        // Sharpens a still picture. The browser counts four frames a second as motion, so stay below.
        format.setLong(MediaFormat.KEY_REPEAT_PREVIOUS_FRAME_AFTER, 400_000);
        format.setInteger(MediaFormat.KEY_PRIORITY, 0);
        format.setInteger(MediaFormat.KEY_LATENCY, 1);
        format.setInteger(MediaFormat.KEY_MAX_B_FRAMES, 0);
        // Qualcomm encoders finish a picture about 6 ms sooner; others ignore the key.
        format.setInteger("vendor.qti-ext-enc-low-latency.enable", 1);
        if (baseline) {
            format.setInteger(MediaFormat.KEY_PROFILE, MediaCodecInfo.CodecProfileLevel.AVCProfileConstrainedBaseline);
            format.setInteger(MediaFormat.KEY_LEVEL, MediaCodecInfo.CodecProfileLevel.AVCLevel51);
        }
        return format;
    }

    private MediaCodec createEncoder() throws IOException {
        MediaCodec codec = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC);
        try {
            codec.configure(format(true), null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
            return codec;
        } catch (RuntimeException unsupported) {
            codec.release();
        }
        codec = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC);
        try {
            codec.configure(format(false), null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
            return codec;
        } catch (RuntimeException error) {
            codec.release();
            throw error;
        }
    }

    private void run() {
        try (LocalSocket socket = listener.accept()) {
            synchronized (this) {
                if (closed) return;
                client = socket;
            }
            Thread commands = new Thread(() -> readCommands(socket), "webadb-display-encoder-commands");
            commands.setDaemon(true);
            commands.start();
            DataOutputStream output = new DataOutputStream(new BufferedOutputStream(socket.getOutputStream(), 65536));
            // An encoder has a fixed size, so every size change starts a new one.
            while (encode(output)) {}
        } catch (IOException | RuntimeException | LinkageError error) {
            synchronized (this) { if (!closed) System.err.println("Display encoder: " + error); }
        } finally {
            close();
            onClosed.run();
        }
    }

    /** Returns true when the picture size changed and a new encoder is needed. */
    private boolean encode(DataOutputStream output) throws IOException {
        MediaCodec codec = null;
        Surface surface = null;
        VirtualDisplay mirror = null;
        try {
            int[] current;
            synchronized (this) {
                if (closed) return false;
                resized = false;
                current = size;
                codec = createEncoder();
                surface = codec.createInputSurface();
                codec.start();
                encoder = codec;
            }
            // A still display gives no picture until something on it changes.
            mirror = mirrors.create(current[0], current[1], surface);
            if (mirror == null) throw new IllegalStateException("无法镜像应用显示");
            return writeUnits(codec, output);
        } finally {
            synchronized (this) { encoder = null; }
            if (mirror != null) mirror.release();
            if (codec != null) {
                try { codec.stop(); } catch (RuntimeException ignored) {}
                codec.release();
            }
            if (surface != null) surface.release();
        }
    }

    /** Returns true to continue with a new size, false when done. */
    private boolean writeUnits(MediaCodec codec, DataOutputStream output) throws IOException {
        MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
        byte[] config = new byte[0];
        while (true) {
            synchronized (this) { if (closed) return false; }
            if (resized) return true;
            int index = codec.dequeueOutputBuffer(info, 100_000);
            if (index < 0) continue;
            byte[] unit = new byte[info.size];
            ByteBuffer buffer = codec.getOutputBuffer(index);
            if (buffer != null && info.size > 0) {
                buffer.position(info.offset);
                buffer.get(unit);
            }
            codec.releaseOutputBuffer(index, false);
            if ((info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) return false;
            if ((info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0) { config = unit; continue; }
            if (unit.length == 0) continue;
            boolean key = (info.flags & MediaCodec.BUFFER_FLAG_KEY_FRAME) != 0;
            // Every key frame carries SPS and PPS so a viewer can join or recover at any of them.
            boolean prefix = key && lacksParameters(unit);
            output.writeByte(key ? 1 : 0);
            output.writeLong(info.presentationTimeUs);
            output.writeInt(unit.length + (prefix ? config.length : 0));
            if (prefix) output.write(config);
            output.write(unit);
            output.flush();
        }
    }

    private void readCommands(LocalSocket socket) {
        try {
            DataInputStream input = new DataInputStream(socket.getInputStream());
            while (true) {
                int command = input.readUnsignedByte();
                int value = input.readInt();
                Bundle parameters = new Bundle();
                synchronized (this) {
                    if (command == COMMAND_BITRATE) {
                        bitrate = clampBitrate(value);
                        parameters.putInt(MediaCodec.PARAMETER_KEY_VIDEO_BITRATE, bitrate);
                    } else if (command == COMMAND_KEY_FRAME) {
                        parameters.putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0);
                    } else if (command == COMMAND_MAX_SIDE && validMaxSide(value)) {
                        size = encodedSize(sourceWidth, sourceHeight, value);
                        resized = true;
                        continue;
                    } else throw new IOException("未知的编码命令");
                    if (encoder != null) encoder.setParameters(parameters);
                }
            }
        } catch (IOException | IllegalStateException done) {
            close();
        }
    }

    @Override public void close() {
        LocalSocket current;
        synchronized (this) {
            if (closed) return;
            closed = true;
            current = client;
        }
        if (current != null) {
            try { current.shutdownInput(); } catch (IOException ignored) {}
            try { current.shutdownOutput(); } catch (IOException ignored) {}
        } else {
            // accept() has no timeout: connect once so the waiting thread can exit.
            try (LocalSocket wake = new LocalSocket()) { wake.connect(new LocalSocketAddress(socketName)); }
            catch (IOException ignored) {}
        }
        try { listener.close(); } catch (IOException ignored) {}
    }
}
