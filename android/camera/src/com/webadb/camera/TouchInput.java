package com.webadb.camera;

import android.hardware.input.VirtualTouchEvent;
import android.hardware.input.VirtualTouchscreen;
import android.net.LocalServerSocket;
import android.net.LocalSocket;
import android.net.LocalSocketAddress;
import android.os.SystemClock;
import java.io.DataInputStream;
import java.io.IOException;
import java.util.function.Supplier;

/**
 * Takes the touches of one app window from its own socket, so they never wait behind a screenshot.
 * Packets: [u8 action][u32 time in ms][f32 x][f32 y]. The time comes from the browser: packets that
 * were held up together keep their real spacing, which is what decides the speed of a fling.
 */
final class TouchInput implements AutoCloseable {
    private static final int CONNECT_TIMEOUT_MS = 10_000;

    private final int displayId;
    private final String socketName;
    private final Supplier<VirtualTouchscreen> touchscreen;
    private final Runnable onClosed;
    private final LocalServerSocket listener;
    private LocalSocket client;
    private boolean closed;
    private boolean timed = true;

    TouchInput(int displayId, String socketName, Supplier<VirtualTouchscreen> touchscreen, Runnable onClosed) throws IOException {
        this.displayId = displayId;
        this.socketName = socketName;
        this.touchscreen = touchscreen;
        this.onClosed = onClosed;
        listener = new LocalServerSocket(socketName);
        new Thread(this::run, "webadb-touch").start();
        Thread timeout = new Thread(() -> {
            try { Thread.sleep(CONNECT_TIMEOUT_MS); } catch (InterruptedException ignored) {}
            boolean unused;
            synchronized (this) { unused = client == null; }
            if (unused) close();
        }, "webadb-touch-timeout");
        timeout.setDaemon(true);
        timeout.start();
    }

    int displayId() { return displayId; }

    /** Places browser times on the phone's clock: never in the future and always moving forward. */
    static final class Clock {
        private long offset;
        private long last;

        long place(boolean first, long time, long now) {
            // The packet that travelled fastest shows the true offset between the clocks.
            offset = first ? now - time : Math.min(offset, now - time);
            last = Math.max(last + 1, Math.min(now, offset + time));
            return last;
        }
    }

    private void run() {
        android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_URGENT_DISPLAY);
        boolean down = false;
        float x = 0;
        float y = 0;
        try (LocalSocket socket = listener.accept()) {
            synchronized (this) {
                if (closed) return;
                client = socket;
            }
            DataInputStream input = new DataInputStream(socket.getInputStream());
            Clock clock = new Clock();
            while (true) {
                int action = input.readUnsignedByte();
                long time = input.readInt() & 0xffffffffL;
                x = input.readFloat();
                y = input.readFloat();
                long placed = clock.place(action == VirtualTouchEvent.ACTION_DOWN, time, SystemClock.uptimeMillis());
                if (action != VirtualTouchEvent.ACTION_DOWN && !down) continue;
                down = action == VirtualTouchEvent.ACTION_DOWN || action == VirtualTouchEvent.ACTION_MOVE;
                send(action, x, y, placed);
            }
        } catch (IOException done) {
            // The viewer left.
        } catch (RuntimeException | LinkageError error) {
            System.err.println("Touch input: " + error);
        } finally {
            // Never leave a finger on the screen.
            if (down) {
                try { send(VirtualTouchEvent.ACTION_CANCEL, x, y, SystemClock.uptimeMillis()); }
                catch (RuntimeException | LinkageError gone) { /* The display is gone as well. */ }
            }
            close();
            onClosed.run();
        }
    }

    private void send(int action, float x, float y, long time) {
        VirtualTouchscreen target = touchscreen.get();
        if (target != null) target.sendTouchEvent(event(action, x, y, timed ? time : 0));
    }

    private VirtualTouchEvent event(int action, float x, float y, long time) {
        VirtualTouchEvent.Builder builder = builder(action, x, y);
        if (time > 0) {
            try { builder.setEventTimeNanos(time * 1_000_000L); }
            catch (NoSuchMethodError unsupported) { timed = false; }
        }
        return builder.build();
    }

    static VirtualTouchEvent.Builder builder(int action, float x, float y) {
        boolean cancel = action == VirtualTouchEvent.ACTION_CANCEL;
        return new VirtualTouchEvent.Builder()
                .setPointerId(0).setToolType(cancel ? VirtualTouchEvent.TOOL_TYPE_PALM : VirtualTouchEvent.TOOL_TYPE_FINGER)
                .setAction(action).setX(x).setY(y)
                .setPressure(cancel || action == VirtualTouchEvent.ACTION_UP ? 0 : 1);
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
        } else {
            // accept() has no timeout: connect once so the waiting thread can exit.
            try (LocalSocket wake = new LocalSocket()) { wake.connect(new LocalSocketAddress(socketName)); }
            catch (IOException ignored) {}
        }
        try { listener.close(); } catch (IOException ignored) {}
    }
}
