package com.webadb.phone;

import android.content.Context;
import android.media.AudioAttributes;
import android.media.AudioDeviceInfo;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.AudioTrack;
import android.media.MediaRecorder;
import android.os.Build;
import java.io.IOException;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;

/** 16k/mono PCM16 wire audio. HAL uplink requires duplicating mono to stereo. */
final class CallAudio {
    final Context context;
    final Consumer<byte[]> downlink;
    final Consumer<String> ended;
    final BooleanSupplier answered;
    final ArrayBlockingQueue<byte[]> uplink = new ArrayBlockingQueue<>(10); // max 200 ms
    final AudioCounters counters = new AudioCounters();
    volatile String gate = "waiting-route";
    volatile int mode;
    volatile int route = -1;
    volatile int output = -1;
    volatile int outputFlags;
    volatile int sessionId = -1;
    volatile int txReopens;
    volatile boolean profileVerified;
    boolean openedInCall;
    AudioDeviceInfo preferredTx;
    volatile boolean running;
    volatile AudioRecord record;
    volatile AudioTrack track;
    Thread capture;
    Thread playback;

    CallAudio(Context context, Consumer<byte[]> downlink, Consumer<String> ended, BooleanSupplier answered) {
        this.context = context;
        this.downlink = downlink;
        this.ended = ended;
        this.answered = answered;
    }

    void start() throws Exception {
        if (running) stop();
        AudioManager manager = context.getSystemService(AudioManager.class);
        AudioDeviceInfo tx = null;
        for (AudioDeviceInfo d : manager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) {
            if (d.getType() == AudioDeviceInfo.TYPE_TELEPHONY) tx = d;
        }
        if (tx == null) throw new IOException("未找到蜂窝通话音频输出设备 (TYPE_TELEPHONY)");
        try {
            AudioRecord.Builder recordBuilder = new AudioRecord.Builder()
                .setAudioSource(MediaRecorder.AudioSource.VOICE_DOWNLINK)
                .setAudioFormat(new AudioFormat.Builder()
                    .setSampleRate(16000)
                    .setChannelMask(AudioFormat.CHANNEL_IN_MONO)
                    .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                    .build())
                .setBufferSizeInBytes(Math.max(4096,
                    AudioRecord.getMinBufferSize(16000, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)));
            if (Build.VERSION.SDK_INT >= 31) {
                recordBuilder.setContext(context);
            }
            record = recordBuilder.build();
            preferredTx = tx;
            openedInCall = manager.getMode() == AudioManager.MODE_IN_CALL;
            track = openTrack(tx);
            record.startRecording();
            running = true;
            capture = new Thread(this::capture, "cellular-downlink");
            playback = new Thread(this::playback, "cellular-uplink");
            capture.start();
            playback.start();
        } catch (Exception e) {
            stop();
            throw e;
        }
    }

    AudioTrack openTrack(AudioDeviceInfo tx) throws Exception {
        AudioTrack result = new AudioTrack.Builder()
            .setAudioAttributes(new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                .build())
            .setAudioFormat(new AudioFormat.Builder()
                .setSampleRate(16000)
                .setChannelMask(AudioFormat.CHANNEL_OUT_STEREO)
                .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                .build())
            .setBufferSizeInBytes(6400)
            .setTransferMode(AudioTrack.MODE_STREAM)
            .build();
        try {
            result.setVolume(0f);
            if (!result.setPreferredDevice(tx)) {
                throw new IOException("Telephony TX preference rejected");
            }
            int count = result.write(new short[3200], 0, 3200, AudioTrack.WRITE_NON_BLOCKING);
            if (count < 0) throw new IOException("TX prefill failed: " + count);
            result.play();
            sessionId = result.getAudioSessionId();
            return result;
        } catch (Exception error) {
            releaseTrack(result);
            throw error;
        }
    }

    static void releaseTrack(AudioTrack value) {
        if (value != null) {
            try { value.setVolume(0f); value.stop(); } catch (Exception ignored) {}
            try { value.release(); } catch (Exception ignored) {}
        }
    }

    void accept(byte[] pcm) throws IOException {
        if (!running || pcm.length != 640) return;
        counters.received(pcm);
        if (!uplink.offer(pcm)) {
            uplink.poll();
            uplink.offer(pcm);
            counters.dropped();
        }
    }

    void capture() {
        try {
            while (running) {
                AudioRecord rec = record;
                if (rec == null) return;
                byte[] frame = new byte[640];
                int offset = 0;
                while (running && offset < frame.length) {
                    int count = rec.read(frame, offset, frame.length - offset, AudioRecord.READ_BLOCKING);
                    if (count <= 0) {
                        if (!running) return;
                        throw new IOException("Downlink read failed: " + count);
                    }
                    offset += count;
                }
                if (running) downlink.accept(frame);
            }
        } catch (Exception e) {
            if (running) {
                stop();
                ended.accept(e.getMessage() != null ? e.getMessage() : e.toString());
            }
        }
    }

    void playback() {
        boolean routed = false;
        long profileDeadline = 0;
        long nextCheck = 0;
        try {
            while (running) {
                mode = context.getSystemService(AudioManager.class).getMode();
                if (mode == AudioManager.MODE_IN_CALL && !openedInCall) {
                    gate = "waiting-profile";
                    synchronized (this) {
                        if (!running) return;
                        releaseTrack(track);
                        track = null;
                        track = openTrack(preferredTx);
                        openedInCall = true;
                        txReopens++;
                    }
                }
                AudioTrack currentTrack = track;
                if (currentTrack == null) return;
                AudioDeviceInfo actual = currentTrack.getRoutedDevice();
                route = actual == null ? -1 : actual.getType();
                boolean safe = mode == AudioManager.MODE_IN_CALL && route == AudioDeviceInfo.TYPE_TELEPHONY;
                if (!safe) {
                    gate = "waiting-route";
                    currentTrack.setVolume(0f);
                    if (routed) throw new IOException("Telephony TX route or call mode changed");
                    Thread.sleep(5);
                    continue;
                }
                if (!profileVerified) {
                    gate = "waiting-profile";
                    if (profileDeadline == 0) profileDeadline = System.currentTimeMillis() + 3000;
                    if (System.currentTimeMillis() >= nextCheck) {
                        AudioPolicyRoute selected = AudioPolicyRoute.find(PhonePlatform.dumpAudioPolicy(), sessionId);
                        output = selected.output;
                        outputFlags = selected.flags;
                        profileVerified = selected.injectable();
                        nextCheck = System.currentTimeMillis() + 100;
                    }
                    if (!profileVerified) {
                        if (System.currentTimeMillis() > profileDeadline) {
                            throw new IOException("INCALL_MUSIC profile missing: output=" + output
                                + " flags=0x" + Integer.toHexString(outputFlags));
                        }
                        Thread.sleep(10);
                        continue;
                    }
                }
                routed = true;
                boolean canSpeak = answered.getAsBoolean();
                gate = canSpeak ? "open" : "waiting-active";
                currentTrack.setVolume(canSpeak ? 0.65f : 0f);
                byte[] bytes = uplink.poll(20, TimeUnit.MILLISECONDS);
                short[] stereo = new short[640];
                boolean injected = bytes != null && canSpeak;
                if (injected) {
                    for (int i = 0; i < 320; i++) {
                        stereo[2 * i] = stereo[2 * i + 1] = (short) ((bytes[2 * i] & 255) | (bytes[2 * i + 1] << 8));
                    }
                }
                int offset = 0;
                while (running && offset < stereo.length) {
                    int count = currentTrack.write(stereo, offset, stereo.length - offset, AudioTrack.WRITE_NON_BLOCKING);
                    if (count < 0) {
                        if (!running) return;
                        throw new IOException("Uplink write failed: " + count);
                    }
                    if (count == 0) {
                        Thread.sleep(2);
                        continue;
                    }
                    offset += count;
                }
                if (running && injected) counters.written(bytes);
            }
        } catch (Exception e) {
            if (running) {
                stop();
                ended.accept(e.getMessage() != null ? e.getMessage() : e.toString());
            }
        }
    }

    void stop() {
        AudioRecord rec;
        AudioTrack trk;
        Thread cap;
        Thread play;
        synchronized (this) {
            running = false;
            gate = "stopped";
            uplink.clear();
            rec = record;
            record = null;
            trk = track;
            track = null;
            cap = capture;
            capture = null;
            play = playback;
            playback = null;
        }
        // Stop native streams & interrupt workers first so blocking reads/sleeps exit before release()
        if (rec != null) {
            try { rec.stop(); } catch (Exception ignored) {}
        }
        if (trk != null) {
            try { trk.setVolume(0f); trk.stop(); } catch (Exception ignored) {}
        }
        Thread self = Thread.currentThread();
        if (cap != null && cap != self) {
            cap.interrupt();
            try { cap.join(500); } catch (InterruptedException ignored) { self.interrupt(); }
        }
        if (play != null && play != self) {
            play.interrupt();
            try { play.join(500); } catch (InterruptedException ignored) { self.interrupt(); }
        }
        if (rec != null) {
            try { rec.release(); } catch (Exception ignored) {}
        }
        if (trk != null) {
            try { trk.release(); } catch (Exception ignored) {}
        }
    }
}
