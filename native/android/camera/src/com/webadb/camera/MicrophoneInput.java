package com.webadb.camera;

import android.companion.virtual.VirtualDeviceManager.VirtualDevice;
import android.companion.virtual.audio.AudioInjection;
import android.companion.virtual.audio.VirtualAudioDevice;
import android.content.Context;
import android.hardware.display.VirtualDisplay;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioTrack;
import android.media.audiopolicy.AudioMix;
import android.media.audiopolicy.AudioMixingRule;
import android.media.audiopolicy.AudioPolicy;
import android.net.LocalServerSocket;
import android.net.LocalSocket;
import android.os.Looper;
import java.io.DataInputStream;
import java.io.EOFException;
import java.io.IOException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

final class MicrophoneInput implements AutoCloseable {
    private static final int SAMPLE_RATE = 48000;
    private static final int PACKET_BYTES = SAMPLE_RATE * 2 / 25;

    private final Object audioLock = new Object();
    private final LocalServerSocket listener;
    private LocalSocket client;
    private boolean closed;

    // Dual-routing AudioPolicy mode (Android 14+ multi-window shared microphone)
    private final boolean shared;
    private final Context deviceContext;
    private final AudioManager audioManager;
    private final Looper looper;
    private final int recordingSessionId;
    private AudioPolicy audioPolicy;
    private final List<AudioTrack> tracks = new ArrayList<>();
    private int[] activeUids = new int[0];

    // Legacy single-display VirtualAudioDevice fallback (Android 13 / restricted devices)
    private final VirtualAudioDevice legacyAudio;
    private final AudioInjection legacyInjection;

    private static AudioFormat audioFormat() {
        return new AudioFormat.Builder()
                .setSampleRate(SAMPLE_RATE)
                .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                .setChannelMask(AudioFormat.CHANNEL_IN_MONO)
                .build();
    }

    static int[] normalizeUids(int[] rawUids) {
        if (rawUids == null || rawUids.length == 0) {
            return new int[0];
        }
        int[] copy = Arrays.copyOf(rawUids, rawUids.length);
        Arrays.sort(copy);
        int count = 0;
        for (int uid : copy) {
            if (uid < 0) continue;
            if (count == 0 || copy[count - 1] != uid) {
                copy[count++] = uid;
            }
        }
        return Arrays.copyOf(copy, count);
    }

    MicrophoneInput(
            Context deviceContext,
            Looper looper,
            int recordingSessionId,
            int[] rawUids,
            String socketName) throws IOException {
        this.shared = true;
        this.deviceContext = deviceContext;
        this.audioManager = deviceContext.getSystemService(AudioManager.class);
        if (this.audioManager == null) {
            throw new IllegalStateException("系统音频服务不可用");
        }
        this.looper = looper;
        this.recordingSessionId = recordingSessionId;
        this.legacyAudio = null;
        this.legacyInjection = null;
        try {
            registerDualRoutingLocked(normalizeUids(rawUids));
            this.listener = new LocalServerSocket(socketName);
            new Thread(this::pump, "webadb-microphone").start();
        } catch (IOException | RuntimeException | LinkageError error) {
            unregisterDualRoutingLocked();
            throw error;
        }
    }

    MicrophoneInput(VirtualDevice device, VirtualDisplay display, String socketName) throws IOException {
        this.shared = false;
        this.deviceContext = null;
        this.audioManager = null;
        this.looper = null;
        this.recordingSessionId = 0;
        this.legacyAudio = device.createVirtualAudioDevice(display, null, null);
        try {
            this.legacyInjection = legacyAudio.startAudioInjection(audioFormat());
            pending.add(new PendingAudio());
            this.listener = new LocalServerSocket(socketName);
            new Thread(this::pump, "webadb-microphone").start();
        } catch (IOException | RuntimeException | LinkageError error) {
            legacyAudio.close();
            throw error;
        }
    }

    boolean isShared() {
        return shared;
    }

    int[] getActiveUids() {
        synchronized (audioLock) {
            return Arrays.copyOf(activeUids, activeUids.length);
        }
    }

    void updateUids(int[] rawUids) {
        if (!shared) return;
        int[] normalized = normalizeUids(rawUids);
        RuntimeException failure = null;
        synchronized (audioLock) {
            if (closed || Arrays.equals(activeUids, normalized)) {
                return;
            }
            unregisterDualRoutingLocked();
            try {
                registerDualRoutingLocked(normalized);
            } catch (RuntimeException error) {
                failure = error;
            }
        }
        if (failure != null) {
            close();
            throw failure;
        }
    }

    private static AudioMix createSessionMix(int sessionId) {
        AudioMixingRule rule = new AudioMixingRule.Builder()
                .setTargetMixRole(AudioMixingRule.MIX_ROLE_INJECTOR)
                .addMixRule(AudioMixingRule.RULE_MATCH_AUDIO_SESSION_ID, sessionId)
                .build();
        return new AudioMix.Builder(rule)
                .setRouteFlags(AudioMix.ROUTE_FLAG_LOOP_BACK)
                .setFormat(audioFormat())
                .build();
    }

    private static AudioMix createUidMix(int[] uids) {
        AudioMixingRule.Builder rule = new AudioMixingRule.Builder()
                .setTargetMixRole(AudioMixingRule.MIX_ROLE_INJECTOR);
        for (int uid : uids) {
            rule.addMixRule(AudioMixingRule.RULE_MATCH_UID, uid);
        }
        return new AudioMix.Builder(rule.build())
                .setRouteFlags(AudioMix.ROUTE_FLAG_LOOP_BACK)
                .setFormat(audioFormat())
                .build();
    }

    private AudioPolicy tryRegister(List<AudioMix> mixes) {
        if (mixes.isEmpty()) return null;
        AudioPolicy.Builder builder = new AudioPolicy.Builder(deviceContext).setLooper(looper);
        for (AudioMix mix : mixes) {
            builder.addMix(mix);
        }
        AudioPolicy policy = builder.build();
        if (audioManager.registerAudioPolicy(policy) != AudioManager.SUCCESS) {
            return null;
        }
        return policy;
    }

    private void registerDualRoutingLocked(int[] normalizedUids) {
        AudioMix sessionMix = recordingSessionId > 0 ? createSessionMix(recordingSessionId) : null;
        AudioMix uidMix = normalizedUids.length > 0 ? createUidMix(normalizedUids) : null;

        List<AudioMix> candidate = new ArrayList<>();
        if (sessionMix != null) candidate.add(sessionMix);
        if (uidMix != null) candidate.add(uidMix);
        if (candidate.isEmpty()) {
            throw new IllegalStateException("缺少可注入的音频会话或目标应用");
        }

        List<AudioMix> registeredMixes = new ArrayList<>();
        AudioPolicy policy = tryRegister(candidate);
        if (policy != null) {
            registeredMixes.addAll(candidate);
        } else if (sessionMix != null && uidMix != null) {
            // Single-slot r_submix fallback: only accept UID mix because it still covers all target
            // apps; falling back to session-only would silently drop legacy/default-context apps.
            policy = tryRegister(List.of(uidMix));
            if (policy != null) {
                registeredMixes.add(uidMix);
            }
        }
        if (policy == null) {
            throw new IllegalStateException("注册虚拟麦克风音频策略失败");
        }

        try {
            for (AudioMix mix : registeredMixes) {
                AudioTrack track = policy.createAudioTrackSource(mix);
                if (track.getState() != AudioTrack.STATE_INITIALIZED) {
                    track.release();
                    throw new IllegalStateException("虚拟麦克风 AudioTrack 初始化失败");
                }
                track.play();
                tracks.add(track);
                pending.add(new PendingAudio());
            }
        } catch (RuntimeException error) {
            for (AudioTrack track : tracks) {
                try { track.stop(); } catch (RuntimeException ignored) {}
                try { track.release(); } catch (RuntimeException ignored) {}
            }
            tracks.clear();
            pending.clear();
            try { audioManager.unregisterAudioPolicy(policy); } catch (RuntimeException ignored) {}
            throw error;
        }

        audioPolicy = policy;
        activeUids = normalizedUids;
    }

    private void unregisterDualRoutingLocked() {
        for (AudioTrack track : tracks) {
            try { track.stop(); } catch (RuntimeException ignored) {}
            try { track.release(); } catch (RuntimeException ignored) {}
        }
        tracks.clear();
        pending.clear();
        activeUids = new int[0];
        if (audioPolicy != null && audioManager != null) {
            try { audioManager.unregisterAudioPolicy(audioPolicy); } catch (RuntimeException ignored) {}
            audioPolicy = null;
        }
    }

    static final class PendingAudio {
        private final byte[] tail = new byte[PACKET_BYTES];
        private int size;
        private long dropped;
        private long shortWrites;

        interface Sink {
            int write(byte[] bytes, int length);
        }

        void send(byte[] pcm, Sink sink) throws IOException {
            if (size > 0) {
                int written = sink.write(tail, size);
                if (written < 0) throw new IOException("虚拟麦克风补写失败 " + written);
                dropped += size - written;
            }
            int written = sink.write(pcm, pcm.length);
            if (written < 0) throw new IOException("虚拟麦克风写入失败 " + written);
            size = pcm.length - written;
            if (size == 0) return;
            System.arraycopy(pcm, written, tail, 0, size);
            if (++shortWrites % 100 == 0)
                System.err.println("Microphone short writes=" + shortWrites + " dropped bytes=" + dropped);
        }
    }

    private final List<PendingAudio> pending = new ArrayList<>();

    private void writePacket(byte[] pcm) throws IOException {
        if (!shared) {
            pending.get(0).send(pcm, (bytes, length) ->
                    legacyInjection.write(bytes, 0, length, AudioTrack.WRITE_NON_BLOCKING));
            return;
        }
        synchronized (audioLock) {
            if (closed) return;
            for (int i = 0; i < tracks.size(); i++) {
                AudioTrack track = tracks.get(i);
                pending.get(i).send(pcm, (bytes, length) ->
                        track.write(bytes, 0, length, AudioTrack.WRITE_NON_BLOCKING));
            }
        }
    }

    private void pump() {
        try (LocalSocket socket = listener.accept()) {
            synchronized (this) {
                if (closed) return;
                client = socket;
            }
            socket.setSoTimeout(5000);
            DataInputStream input = new DataInputStream(socket.getInputStream());
            byte[] pcm = new byte[PACKET_BYTES];
            while (true) {
                input.readFully(pcm);
                writePacket(pcm);
            }
        } catch (EOFException ignored) {
        } catch (IOException | RuntimeException error) {
            synchronized (this) {
                if (!closed) System.err.println("Microphone input: " + error);
            }
        } finally {
            close();
        }
    }

    @Override public void close() {
        synchronized (this) {
            if (closed) return;
            closed = true;
            try { if (client != null) client.close(); } catch (IOException ignored) {}
            try { listener.close(); } catch (IOException ignored) {}
        }
        synchronized (audioLock) {
            if (shared) {
                unregisterDualRoutingLocked();
            } else if (legacyAudio != null) {
                legacyAudio.close();
            }
        }
    }
}
