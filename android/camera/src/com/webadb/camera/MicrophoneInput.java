package com.webadb.camera;

import android.companion.virtual.VirtualDeviceManager.VirtualDevice;
import android.companion.virtual.audio.AudioInjection;
import android.companion.virtual.audio.VirtualAudioDevice;
import android.hardware.display.VirtualDisplay;
import android.media.AudioFormat;
import android.media.AudioTrack;
import android.net.LocalServerSocket;
import android.net.LocalSocket;
import java.io.DataInputStream;
import java.io.EOFException;
import java.io.IOException;

final class MicrophoneInput implements AutoCloseable {
    private static final int SAMPLE_RATE = 48000;
    private static final int PACKET_BYTES = SAMPLE_RATE * 2 / 25;
    private final VirtualAudioDevice audio;
    private final LocalServerSocket listener;
    private LocalSocket client;
    private boolean closed;

    MicrophoneInput(VirtualDevice device, VirtualDisplay display, String socketName) throws IOException {
        audio = device.createVirtualAudioDevice(display, null, null);
        try {
            AudioInjection injection = audio.startAudioInjection(new AudioFormat.Builder()
                    .setSampleRate(SAMPLE_RATE)
                    .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                    .setChannelMask(AudioFormat.CHANNEL_IN_MONO)
                    .build());
            listener = new LocalServerSocket(socketName);
            new Thread(() -> pump(injection), "webadb-microphone").start();
        } catch (IOException | RuntimeException | LinkageError error) {
            audio.close();
            throw error;
        }
    }

    private void pump(AudioInjection injection) {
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
                int written = injection.write(pcm, 0, pcm.length, AudioTrack.WRITE_NON_BLOCKING);
                if (written < 0) throw new IOException("虚拟麦克风写入失败 " + written);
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

    @Override public synchronized void close() {
        if (closed) return;
        closed = true;
        try { if (client != null) client.close(); } catch (IOException ignored) {}
        try { listener.close(); } catch (IOException ignored) {}
        audio.close();
    }
}
