package com.webadb.camera;

import android.companion.AssociationInfo;
import android.companion.CompanionDeviceManager;
import android.companion.virtual.VirtualDeviceManager;
import android.companion.virtual.VirtualDeviceParams;
import android.companion.virtual.camera.VirtualCamera;
import android.companion.virtual.camera.VirtualCameraCallback;
import android.companion.virtual.camera.VirtualCameraConfig;
import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.PixelFormat;
import android.graphics.RectF;
import android.hardware.camera2.CameraMetadata;
import android.hardware.display.DisplayManager;
import android.hardware.input.VirtualTouchEvent;
import android.media.Image;
import android.media.ImageReader;
import android.hardware.display.VirtualDisplay;
import android.net.LocalServerSocket;
import android.net.LocalSocket;
import android.os.Looper;
import android.view.Surface;
import java.io.DataInputStream;
import java.io.EOFException;
import java.io.OutputStream;
import java.lang.reflect.InvocationTargetException;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;
import org.json.JSONObject;

public final class CameraServer implements AutoCloseable {
    static final int MAX_FRAME = 2 * 1024 * 1024;
    private final Context context;
    private final Map<String, Surface> surfaces = new HashMap<>();
    /** Streams the GPU could not draw on. JPEG still reaches them through a canvas. */
    private final java.util.Set<String> unbound = new java.util.HashSet<>();
    private final Map<Integer, android.hardware.input.VirtualTouchscreen> touchscreens = new java.util.concurrent.ConcurrentHashMap<>();
    private final Map<Integer, VirtualDisplay> displays = new HashMap<>();
    private final Map<Integer, ImageReader> displayReaders = new HashMap<>();
    private static final class DisplayFrame {
        final Image image;
        String preview;
        String frameId;
        DisplayFrame(Image image) { this.image = image; }
    }
    private static final class Preview {
        int[] pixels;
        String id;
    }
    private final Map<ImageReader, Preview> previews = new HashMap<>();
    private final Map<ImageReader, DisplayFrame> displayFrames = new HashMap<>();
    private final android.os.HandlerThread displayThread = new android.os.HandlerThread("webadb-display");
    private final Paint paint = new Paint(Paint.FILTER_BITMAP_FLAG);
    private Bitmap frame;
    // GPU path for every camera surface; null with glFailed means canvas fallback.
    private VideoRenderer renderer;
    private boolean glFailed;
    private final Automation automation = new Automation();
    private final java.util.Set<String> cameraPermissions = new java.util.HashSet<>();
    private VirtualDeviceManager.VirtualDevice device;
    private VirtualDisplay display;
    private VirtualCamera front;
    private VirtualCamera back;
    private MicrophoneInput microphone;
    private final java.util.Set<DisplayEncoder> encoders = java.util.concurrent.ConcurrentHashMap.newKeySet();
    private final java.util.Set<TouchInput> touchInputs = java.util.concurrent.ConcurrentHashMap.newKeySet();
    private int microphoneDisplayId;
    private int recordingSessionId;
    private int cameraWidth;
    private int cameraHeight;
    private boolean cameraSupported;
    private int cameraGeneration;
    private String associationMac;
    private final java.util.concurrent.atomic.AtomicBoolean closed = new java.util.concurrent.atomic.AtomicBoolean();

    private CameraServer(Context context, int cameraWidth, int cameraHeight) {
        this.context = context;
        this.cameraWidth = cameraWidth;
        this.cameraHeight = cameraHeight;
        displayThread.start();
    }

    private void stopMicrophone() {
        MicrophoneInput input = microphone;
        microphone = null;
        if (input != null) input.close();
    }

    private int[] startEncoder(JSONObject request) throws Exception {
        int id = request.getInt("displayId");
        ImageReader source = displayReaders.get(id);
        String socketName = request.getString("socketName");
        int maxSide = request.getInt("maxSide");
        if (source == null || !socketName.matches("webadb-video-[a-f0-9-]{36}") || !DisplayEncoder.validMaxSide(maxSide))
            throw new IllegalArgumentException("无效的视频编码请求");
        if (encoders.size() >= 8) throw new IllegalStateException("同时编码的窗口过多");
        int[] size = DisplayEncoder.encodedSize(source.getWidth(), source.getHeight(), maxSide);
        java.util.concurrent.atomic.AtomicReference<DisplayEncoder> self = new java.util.concurrent.atomic.AtomicReference<>();
        DisplayEncoder encoder = new DisplayEncoder(id, source.getWidth(), source.getHeight(), maxSide, request.getInt("bitrate"), socketName,
                (width, height, surface) -> createMirror(id, width, height, surface),
                () -> { DisplayEncoder done = self.get(); if (done != null) encoders.remove(done); });
        self.set(encoder);
        encoders.add(encoder);
        return size;
    }

    private void stopEncoders(int displayId) {
        for (DisplayEncoder encoder : encoders)
            if (displayId < 0 || encoder.displayId() == displayId) { encoders.remove(encoder); encoder.close(); }
    }

    private void startTouch(int id, String socketName) throws java.io.IOException {
        if (!touchscreens.containsKey(id) || !socketName.matches("webadb-touch-[a-f0-9-]{36}"))
            throw new IllegalArgumentException("无效的触控请求");
        if (touchInputs.size() >= 32) throw new IllegalStateException("触控连接过多");
        java.util.concurrent.atomic.AtomicReference<TouchInput> self = new java.util.concurrent.atomic.AtomicReference<>();
        TouchInput input = new TouchInput(id, socketName, () -> touchscreens.get(id),
                () -> { TouchInput done = self.get(); if (done != null) touchInputs.remove(done); });
        self.set(input);
        touchInputs.add(input);
    }

    /** Another sender takes over the one finger this display has: end the gesture in progress first. */
    private void interruptTouch(int displayId) {
        for (TouchInput input : touchInputs) if (input.displayId() == displayId) input.interrupt();
    }

    private void stopTouch(int displayId) {
        for (TouchInput input : touchInputs)
            if (displayId < 0 || input.displayId() == displayId) { touchInputs.remove(input); input.close(); }
    }

    private static void command(String... args) throws Exception {
        Process process = new ProcessBuilder(args).redirectErrorStream(true).start();
        String output = new String(process.getInputStream().readAllBytes(), StandardCharsets.UTF_8);
        if (process.waitFor() != 0) throw new IllegalStateException(output.trim());
    }

    private JSONObject start(int width, int height, boolean withCamera) throws Exception {
        JSONObject capabilities = Probe.inspect(context);
        if ((withCamera && !capabilities.optBoolean("virtualCameraApi"))
                || !capabilities.optBoolean("createVirtualDevicePermission")) {
            throw new UnsupportedOperationException("系统缺少虚拟摄像头接口或创建权限");
        }
        byte[] random = new byte[5];
        new java.security.SecureRandom().nextBytes(random);
        associationMac = String.format("02:%02X:%02X:%02X:%02X:%02X",
                random[0], random[1], random[2], random[3], random[4]);
        System.out.println("WEBADB_CAMERA_ASSOCIATION " + associationMac);
        command("cmd", "companiondevice", "associate", "0", "com.android.shell", associationMac,
                "android.app.role.COMPANION_DEVICE_APP_STREAMING", "true");
        CompanionDeviceManager companions = context.getSystemService(CompanionDeviceManager.class);
        int associationId = -1;
        for (int attempt = 0; attempt < 50 && associationId < 0; attempt++) {
            for (AssociationInfo association : companions.getMyAssociations()) {
                if (association.getDeviceMacAddress() != null
                        && associationMac.equalsIgnoreCase(association.getDeviceMacAddress().toString())) {
                    associationId = association.getId();
                    break;
                }
            }
            if (associationId < 0) Thread.sleep(100);
        }
        if (associationId < 0) throw new IllegalStateException("未能创建本次摄像头会话的伴生关联");
        VirtualDeviceParams.Builder builder = new VirtualDeviceParams.Builder()
                .setName("WebADB File Camera")
                .setLockState(VirtualDeviceParams.LOCK_STATE_ALWAYS_UNLOCKED);
        cameraSupported = capabilities.optBoolean("virtualCameraApi");
        if (cameraSupported) {
            builder.setDevicePolicy(VirtualDeviceParams.POLICY_TYPE_CAMERA,
                    VirtualDeviceParams.DEVICE_POLICY_CUSTOM);
        }
        recordingSessionId = android.media.AudioManager.AUDIO_SESSION_ID_GENERATE;
        if (capabilities.optBoolean("virtualMicDualRoutingApi")
                && capabilities.optBoolean("modifyAudioRoutingPermission")) {
            android.media.AudioManager audioManager = context.getSystemService(android.media.AudioManager.class);
            if (audioManager != null) {
                int generated = audioManager.generateAudioSessionId();
                if (generated > 0) {
                    recordingSessionId = generated;
                    builder.setDevicePolicy(VirtualDeviceParams.POLICY_TYPE_AUDIO,
                            VirtualDeviceParams.DEVICE_POLICY_CUSTOM);
                    builder.setAudioRecordingSessionId(recordingSessionId);
                }
            }
        }
        device = context.getSystemService(VirtualDeviceManager.class)
                .createVirtualDevice(associationId, builder.build());
        if (withCamera) configureCamera(true, cameraWidth, cameraHeight);
        display = createDisplay(width, height);
        wakeUpIfSupported();
        return new JSONObject().put("type", "ready")
                .put("associationMac", associationMac)
                .put("displayId", display.getDisplay().getDisplayId())
                .put("backCameraId", back == null ? JSONObject.NULL : back.getId())
                .put("frontCameraId", front == null ? JSONObject.NULL : front.getId());
    }

    /** Virtual displays default to 60 Hz; follow the rate the phone's own panel runs at instead. */
    private float panelRefreshRate() {
        android.view.Display panel = context.getSystemService(DisplayManager.class).getDisplay(0);
        return displayRefreshRate(panel == null ? 0 : panel.getRefreshRate());
    }

    /** Panels idle at a few Hz while the phone sleeps, so 60 Hz is the floor; 120 Hz is the cap. */
    static float displayRefreshRate(float panel) {
        return panel > 60 ? Math.min(panel, 120) : 60;
    }

    private VirtualDisplay createVirtualDisplay(int width, int height, Surface surface, int flags) {
        try {
            // A nonzero top inset keeps apps from using the physical phone's status-bar height.
            android.view.DisplayCutout cutout = new android.view.DisplayCutout(
                    android.graphics.Insets.of(0, 1, 0, 0), null,
                    new android.graphics.Rect(width / 2 - 1, 0, width / 2 + 1, 1), null, null);
            android.hardware.display.VirtualDisplayConfig config = new android.hardware.display.VirtualDisplayConfig.Builder(
                    "WebADB", width, height, 320).setSurface(surface).setFlags(flags).setDisplayCutout(cutout)
                    .setRequestedRefreshRate(panelRefreshRate()).build();
            return device.createVirtualDisplay(config, Runnable::run, null);
        } catch (NoSuchMethodError unsupported) {
            @SuppressWarnings("deprecation")
            VirtualDisplay legacy = device.createVirtualDisplay(width, height, 320, surface, flags, Runnable::run, null);
            return legacy;
        }
    }

    /**
     * Copies an app display for video. The copy joins the virtual device's display group: any other
     * mirror follows the phone's own screen and gives no picture while that screen is off.
     */
    private VirtualDisplay createMirror(int id, int width, int height, Surface surface) {
        try {
            android.hardware.display.VirtualDisplayConfig config = new android.hardware.display.VirtualDisplayConfig.Builder(
                    "webadb-encoder", width, height, 320).setSurface(surface).setDisplayIdToMirror(id)
                    .setFlags(DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR
                            | DisplayManager.VIRTUAL_DISPLAY_FLAG_TRUSTED
                            | DisplayManager.VIRTUAL_DISPLAY_FLAG_DEVICE_DISPLAY_GROUP)
                    .setRequestedRefreshRate(panelRefreshRate()).build();
            VirtualDisplay mirror = device.createVirtualDisplay(config, Runnable::run, null);
            if (mirror != null) return mirror;
        } catch (RuntimeException | NoSuchMethodError unsupported) {
            System.err.println("Virtual device mirror: " + unsupported);
        }
        return DisplayManager.createVirtualDisplay("webadb-encoder", width, height, id, surface);
    }

    private VirtualDisplay createDisplay(int width, int height) {
        if (width < 320 || height < 320 || width > 2560 || height > 2560)
            throw new IllegalArgumentException("应用显示尺寸无效");
        int flags = DisplayManager.VIRTUAL_DISPLAY_FLAG_PUBLIC
                | DisplayManager.VIRTUAL_DISPLAY_FLAG_OWN_CONTENT_ONLY
                | DisplayManager.VIRTUAL_DISPLAY_FLAG_TRUSTED
                | DisplayManager.VIRTUAL_DISPLAY_FLAG_SUPPORTS_TOUCH
                | DisplayManager.VIRTUAL_DISPLAY_FLAG_DESTROY_CONTENT_ON_REMOVAL;
        ImageReader reader = createReader(width, height);
        VirtualDisplay result;
        try {
            result = createVirtualDisplay(width, height, reader.getSurface(), flags);
            if (result == null) throw new IllegalStateException("创建应用显示失败");
        } catch (RuntimeException error) { discardReader(reader); throw error; }
        int id = result.getDisplay().getDisplayId();
        try {
            touchscreens.put(id, device.createVirtualTouchscreen(new android.hardware.input.VirtualTouchscreenConfig.Builder(width, height)
                    .setInputDeviceName("webadb-touch-" + id).setAssociatedDisplayId(id).build()));
        } catch (RuntimeException error) { result.release(); discardReader(reader); throw error; }
        displays.put(result.getDisplay().getDisplayId(), result);
        displayReaders.put(result.getDisplay().getDisplayId(), reader);
        return result;
    }

    private void wakeUpIfSupported() {
        try {
            device.getClass().getMethod("wakeUp").invoke(device);
        } catch (NoSuchMethodException unsupported) {
            // Android 14 exposes virtual devices without this convenience method.
        } catch (ReflectiveOperationException error) {
            Throwable cause = error instanceof InvocationTargetException invocation
                    && invocation.getCause() != null ? invocation.getCause() : error;
            throw new IllegalStateException("唤醒虚拟设备失败: " + cause, cause);
        }
    }

    private ImageReader createReader(int width, int height) {
        ImageReader reader = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 3);
        reader.setOnImageAvailableListener(source -> {
            synchronized (displayFrames) {
                Image image;
                try { image = source.acquireLatestImage(); }
                catch (IllegalStateException closed) { return; }
                if (image == null) return;
                DisplayFrame old = displayFrames.put(source, new DisplayFrame(image));
                if (old != null) old.image.close();
            }
        }, new android.os.Handler(displayThread.getLooper()));
        return reader;
    }

    private JSONObject encodeFrame(ImageReader reader, boolean original, String since, boolean tiled) throws Exception {
        JSONObject result = new JSONObject().put("type", "displayFrame");
        Preview previous = previews.get(reader);
        DisplayFrame current;
        Bitmap pixels;
        synchronized (displayFrames) {
            current = displayFrames.get(reader);
            if (current == null) return result.put("jpeg", "");
            if (!original && current.frameId != null && current.frameId.equals(since))
                return result.put("unchanged", true);
            if (!original && current.preview != null && (since.isEmpty() || current.frameId != null))
                return result.put("frame", current.frameId).put("jpeg", current.preview);
            Image.Plane plane = current.image.getPlanes()[0];
            int paddedWidth = plane.getRowStride() / plane.getPixelStride();
            pixels = Bitmap.createBitmap(paddedWidth, reader.getHeight(), Bitmap.Config.ARGB_8888);
            pixels.copyPixelsFromBuffer(plane.getBuffer().rewind());
        }
        Bitmap bitmap = Bitmap.createBitmap(pixels, 0, 0, reader.getWidth(), reader.getHeight());
        if (pixels != bitmap) pixels.recycle();
        Bitmap output = bitmap;
        try {
            if (!original && bitmap.getWidth() > 720) {
                output = Bitmap.createScaledBitmap(bitmap, 720,
                        bitmap.getHeight() * 720 / bitmap.getWidth(), true);
            }
            Bitmap region = output;
            if (!original && !since.isEmpty()) {
                int w = output.getWidth(), h = output.getHeight();
                if (current.frameId == null) {
                    int[] next = new int[w * h];
                    output.getPixels(next, 0, w, 0, 0, w, h);
                    if (previous != null && previous.id.equals(since)) {
                        int[] bounds = PreviewDelta.bounds(previous.pixels, next, w);
                        if (bounds == null) {
                            current.frameId = previous.id;
                            return result.put("unchanged", true);
                        }
                        PreviewDelta.Tiles tiles = tiled ? PreviewDelta.tiles(previous.pixels, next, w, bounds) : null;
                        if (tiles != null) {
                            region = Bitmap.createBitmap(tiles.width, tiles.height, Bitmap.Config.ARGB_8888);
                            StringBuilder patch = new StringBuilder("t");
                            int row = 0;
                            for (int[] block : tiles.blocks) {
                                region.setPixels(next, block[1] * w + block[0], w, 0, row, block[2], block[3]);
                                row += (block[3] + 15) & ~15;
                                for (int value : block) patch.append(',').append(value);
                            }
                            result.put("patch", patch.toString());
                        } else if (bounds[2] * bounds[3] < w * h * 0.9) {
                            region = Bitmap.createBitmap(output, bounds[0], bounds[1], bounds[2], bounds[3]);
                            result.put("patch", bounds[0] + "," + bounds[1]);
                        }
                    }
                    Preview preview = new Preview();
                    preview.pixels = next;
                    preview.id = current.frameId = Long.toHexString(System.nanoTime());
                    previews.put(reader, preview);
                }
                result.put("frame", current.frameId);
            }
            try {
                java.io.ByteArrayOutputStream bytes = new java.io.ByteArrayOutputStream();
                int quality = original || since.isEmpty() ? 85 : 76;
                if (!region.compress(Bitmap.CompressFormat.JPEG, quality, bytes)) return result.put("jpeg", "");
                String encoded = android.util.Base64.encodeToString(bytes.toByteArray(), android.util.Base64.NO_WRAP);
                if (!original && output == region) current.preview = encoded;
                return result.put("jpeg", encoded);
            } finally {
                if (region != output) region.recycle();
            }
        } finally {
            if (output != bitmap) output.recycle();
            bitmap.recycle();
        }
    }

    private void discardReader(ImageReader reader) {
        if (reader == null) return;
        previews.remove(reader);
        synchronized (displayFrames) {
            DisplayFrame old = displayFrames.remove(reader);
            if (old != null) old.image.close();
            reader.close();
        }
    }

    private void resizeDisplay(int id, int width, int height) {
        if (width < 320 || height < 320 || width > 2560 || height > 2560)
            throw new IllegalArgumentException("应用显示尺寸无效");
        VirtualDisplay target = displays.get(id);
        ImageReader previous = displayReaders.get(id);
        if (target == null || previous == null) throw new IllegalArgumentException("应用显示已关闭");
        ImageReader replacement = createReader(width, height);
        android.hardware.input.VirtualTouchscreen oldTouch = touchscreens.remove(id);
        if (oldTouch != null) oldTouch.close();
        try {
            target.resize(width, height, 320);
            target.setSurface(replacement.getSurface());
            touchscreens.put(id, device.createVirtualTouchscreen(new android.hardware.input.VirtualTouchscreenConfig.Builder(width, height)
                    .setInputDeviceName("webadb-touch-" + id).setAssociatedDisplayId(id).build()));
            displayReaders.put(id, replacement);
            discardReader(previous);
        } catch (RuntimeException error) {
            target.resize(previous.getWidth(), previous.getHeight(), 320);
            target.setSurface(previous.getSurface());
            discardReader(replacement);
            touchscreens.put(id, device.createVirtualTouchscreen(new android.hardware.input.VirtualTouchscreenConfig.Builder(previous.getWidth(), previous.getHeight())
                    .setInputDeviceName("webadb-touch-" + id).setAssociatedDisplayId(id).build()));
            throw error;
        }
    }

    static int[] legacyPreviewSize(int width, int height) {
        if (height <= 1080) return null;
        int previewWidth = Math.max(2, (int) ((long) width * 1080 / height) / 2 * 2);
        return new int[] { previewWidth, 1080 };
    }

    static void checkCameraSize(int width, int height) {
        if (width < 2 || height < 2 || width > 1280 || height > 1280
                || width % 2 != 0 || height % 2 != 0)
            throw new IllegalArgumentException("摄像头尺寸无效");
    }

    private void configureCamera(boolean enabled, int width, int height) {
        checkCameraSize(width, height);
        if (enabled && !cameraSupported)
            throw new UnsupportedOperationException("系统缺少虚拟摄像头接口");
        if (enabled && back != null && front != null && width == cameraWidth && height == cameraHeight) return;
        releaseCameras();
        if (!enabled) {
            revokeCameraPermissions();
            return;
        }
        cameraWidth = width;
        cameraHeight = height;
        try {
            back = createCamera("WebADB back", CameraMetadata.LENS_FACING_BACK);
            front = createCamera("WebADB front", CameraMetadata.LENS_FACING_FRONT);
        } catch (RuntimeException | LinkageError error) {
            releaseCameras();
            throw new IllegalStateException("创建虚拟摄像头失败", error);
        }
    }

    private void releaseCameras() {
        // Retire callbacks before unregistering. Do not hold the callback
        // monitor across Binder calls, which can wait for a stream to close.
        synchronized (this) {
            cameraGeneration++;
            if (renderer != null) {
                try { renderer.detachAll(); renderer.clear(); }
                catch (Exception error) { System.err.println("Camera render reset: " + error); }
            }
            for (Surface surface : surfaces.values()) surface.release();
            surfaces.clear();
            unbound.clear();
            if (frame != null) { frame.recycle(); frame = null; }
        }
        VirtualCamera oldFront = front;
        VirtualCamera oldBack = back;
        front = back = null;
        try {
            if (oldFront != null) oldFront.close();
        } finally {
            if (oldBack != null) oldBack.close();
        }
    }

    private VirtualCamera createCamera(String name, int facing) {
        VirtualCameraConfig.Builder builder = new VirtualCameraConfig.Builder(name)
                .addStreamConfig(cameraWidth, cameraHeight, PixelFormat.RGBA_8888, 60);
        // Camera1 requires an initial preview size no larger than 1920 x 1080.
        int[] preview = legacyPreviewSize(cameraWidth, cameraHeight);
        if (preview != null)
            builder.addStreamConfig(preview[0], preview[1], PixelFormat.RGBA_8888, 60);
        return device.createVirtualCamera(builder
                .setSensorOrientation(0).setLensFacing(facing)
                .setVirtualCameraCallback(Runnable::run, new CameraStreams(name)).build());
    }

    private final class CameraStreams implements VirtualCameraCallback {
        private final int generation = cameraGeneration;
        private final String name;
        CameraStreams(String name) { this.name = name; }
        private String key(int id) { return name + ":" + id; }

        @Override public void onStreamConfigured(int id, Surface surface, int width, int height, int format) {
            synchronized (CameraServer.this) {
                if (generation != cameraGeneration) { surface.release(); return; }
                Surface old = surfaces.put(key(id), surface);
                if (ensureRenderer() != null) {
                    if (old != null) detachTarget(key(id));
                    if (!bind(key(id), surface) && frame != null) draw(surface);
                } else draw(surface);
                if (old != null) old.release();
            }
        }
        @Override public void onProcessCaptureRequest(int id, long frameId) {
            synchronized (CameraServer.this) {
                if (generation != cameraGeneration) return;
                Surface surface = surfaces.get(key(id));
                if (surface == null) return;
                if (renderer == null) draw(surface);
                else if (!unbound.contains(key(id))) renderer.request(key(id));
                // A canvas keeps the surface to itself, so leave it alone until there is a JPEG.
                else if (frame != null) draw(surface);
            }
        }
        @Override public void onStreamClosed(int id) {
            synchronized (CameraServer.this) {
                if (generation != cameraGeneration) return;
                Surface surface = surfaces.remove(key(id));
                if (surface == null) return;
                unbound.remove(key(id));
                detachTarget(key(id));
                surface.release();
            }
        }
    }

    private boolean bind(String key, Surface surface) {
        try {
            renderer.attach(key, surface);
            unbound.remove(key);
            return true;
        } catch (Exception error) {
            unbound.add(key);
            System.err.println("Camera render attach: " + error);
            return false;
        }
    }

    /** Returns false when an open stream did not take the picture. */
    private boolean draw(Surface surface) {
        if (!surface.isValid()) return true;
        Canvas canvas = null;
        try {
            canvas = surface.lockCanvas(null);
            canvas.drawColor(Color.BLACK);
            if (frame != null) {
                float scale = Math.min((float) canvas.getWidth() / frame.getWidth(),
                        (float) canvas.getHeight() / frame.getHeight());
                float width = frame.getWidth() * scale;
                float height = frame.getHeight() * scale;
                float x = (canvas.getWidth() - width) / 2;
                float y = (canvas.getHeight() - height) / 2;
                canvas.drawBitmap(frame, null, new RectF(x, y, x + width, y + height), paint);
            }
        } catch (RuntimeException error) {
            System.err.println("Camera render: " + error);
            return false;
        } finally {
            if (canvas != null) {
                try { surface.unlockCanvasAndPost(canvas); } catch (RuntimeException ignored) {}
            }
        }
        return true;
    }

    /** JPEG for the streams the GPU could not draw on. */
    private void drawUnbound() {
        for (String key : unbound)
            if (!draw(surfaces.get(key))) throw new IllegalStateException("无法绑定摄像头画面");
    }

    private VideoRenderer ensureRenderer() {
        if (renderer == null && !glFailed) {
            try {
                renderer = new VideoRenderer();
            } catch (Exception | LinkageError error) {
                glFailed = true;
                System.err.println("Camera GPU path unavailable, using canvas: " + error);
            }
        }
        return renderer;
    }

    private void detachTarget(String key) {
        if (renderer == null) return;
        try { renderer.detach(key); } catch (Exception error) { System.err.println("Camera render detach: " + error); }
    }

    private void redrawAll() throws Exception {
        if (renderer != null) { renderer.renderAll(); drawUnbound(); }
        else for (Surface surface : surfaces.values()) draw(surface);
    }

    /** Returns true when a key frame is needed before decoding can continue. */
    private boolean acceptVideo(byte[] unit, boolean key) throws Exception {
        VideoRenderer target;
        int width, height;
        // Feed outside the monitor: waiting for a decoder input buffer must not
        // stall camera stream callbacks.
        synchronized (this) {
            target = ensureRenderer();
            // Decoded video needs the GPU. The error makes the sender fall back to JPEG.
            for (String stream : unbound.toArray(new String[0])) {
                Surface surface = surfaces.get(stream);
                if (surface.isValid() && !bind(stream, surface)) throw new IllegalStateException("无法绑定摄像头画面");
            }
            width = cameraWidth;
            height = cameraHeight;
        }
        if (target == null) throw new UnsupportedOperationException("此手机不支持视频流推流");
        return target.feed(unit, key, width, height);
    }

    private synchronized void acceptFrame(byte[] bytes) {
        Bitmap replacement = null;
        if (bytes.length != 0) {
            BitmapFactory.Options bounds = new BitmapFactory.Options();
            bounds.inJustDecodeBounds = true;
            BitmapFactory.decodeByteArray(bytes, 0, bytes.length, bounds);
            if (bounds.outWidth != cameraWidth || bounds.outHeight != cameraHeight) {
                throw new IllegalArgumentException("输入帧必须为 " + cameraWidth + " × " + cameraHeight);
            }
            replacement = BitmapFactory.decodeByteArray(bytes, 0, bytes.length);
            if (replacement == null) throw new IllegalArgumentException("无法解码输入帧");
        }
        Bitmap previous = frame;
        frame = replacement;
        try {
            if (ensureRenderer() != null) {
                try { renderer.showBitmap(replacement); }
                catch (Exception error) { throw new IllegalStateException("摄像头画面渲染失败", error); }
                drawUnbound();
            } else for (Surface surface : surfaces.values()) draw(surface);
        } finally {
            if (previous != null) previous.recycle();
        }
    }

    private int[] resolveMicrophoneUids(JSONObject request) {
        java.util.List<Integer> resolved = new java.util.ArrayList<>();
        org.json.JSONArray uidArray = request.optJSONArray("uids");
        if (uidArray != null) {
            for (int i = 0; i < uidArray.length(); i++) {
                int uid = uidArray.optInt(i, -1);
                if (uid >= 0) resolved.add(uid);
            }
        }
        org.json.JSONArray packages = request.optJSONArray("packages");
        if (packages != null) {
            android.content.pm.PackageManager pm = context.getPackageManager();
            for (int i = 0; i < packages.length(); i++) {
                JSONObject item = packages.optJSONObject(i);
                if (item == null) continue;
                String packageName = item.optString("packageName", "");
                int userId = item.optInt("userId", 0);
                if (packageName.isEmpty() || userId < 0) continue;
                try {
                    resolved.add(pm.getPackageUidAsUser(packageName, userId));
                } catch (Throwable ignored) {
                    try {
                        int baseUid = pm.getPackageUid(packageName, 0);
                        resolved.add(userId * 100_000 + (baseUid % 100_000));
                    } catch (Throwable ignoredFallback) {}
                }
            }
        }
        int[] result = new int[resolved.size()];
        for (int i = 0; i < resolved.size(); i++) result[i] = resolved.get(i);
        return MicrophoneInput.normalizeUids(result);
    }

    private static void send(OutputStream output, JSONObject event) throws Exception {
        output.write((event.toString() + "\n").getBytes(StandardCharsets.UTF_8));
        output.flush();
    }

    private void serve(LocalSocket socket, int width, int height, boolean withCamera) throws Exception {
        socket.setSoTimeout(15_000);
        OutputStream output = socket.getOutputStream();
        try {
            Thread deadline = new Thread(() -> {
                try {
                    Thread.sleep(12_000);
                    send(output, new JSONObject().put("type", "error").put("message", "系统虚拟设备或摄像头服务没有响应"));
                    close();
                    System.exit(1);
                } catch (InterruptedException done) {
                } catch (Exception error) { System.exit(1); }
            });
            deadline.setDaemon(true);
            deadline.start();
            try { send(output, start(width, height, withCamera)); }
            finally { deadline.interrupt(); }
            DataInputStream input = new DataInputStream(socket.getInputStream());
            long frames = 0;
            while (true) {
                int length;
                try { length = input.readInt(); } catch (EOFException done) { return; }
                if (length == -1) {
                    int commandLength = input.readInt();
                    if (commandLength < 1 || commandLength > 24576) throw new IllegalArgumentException("无效的显示命令");
                    byte[] commandBytes = new byte[commandLength];
                    input.readFully(commandBytes);
                    try {
                    JSONObject request = new JSONObject(new String(commandBytes, StandardCharsets.UTF_8));
                    if (request.getString("type").equals("configureCamera")) {
                        configureCamera(request.getBoolean("enabled"), request.getInt("width"), request.getInt("height"));
                        frames = 0;
                        send(output, new JSONObject().put("type", "camera").put("enabled", back != null));
                    } else if (request.getString("type").equals("repeatFrame")) {
                        synchronized (this) {
                            if (frame == null) throw new IllegalStateException("尚无可重复的摄像头帧");
                            redrawAll();
                        }
                        send(output, new JSONObject().put("type", "frame").put("frames", ++frames));
                    } else if (request.getString("type").equals("createDisplay")) {
                        VirtualDisplay created = createDisplay(request.getInt("width"), request.getInt("height"));
                        wakeUpIfSupported();
                        send(output, new JSONObject().put("type", "display").put("displayId", created.getDisplay().getDisplayId()));
                    } else if (request.getString("type").equals("startEncoder")) {
                        int[] size = startEncoder(request);
                        send(output, new JSONObject().put("type", "encoder").put("width", size[0]).put("height", size[1]));
                    } else if (request.getString("type").equals("startTouch")) {
                        startTouch(request.getInt("displayId"), request.getString("socketName"));
                        send(output, new JSONObject().put("type", "touchInput"));
                    } else if (request.getString("type").equals("resizeDisplay")) {
                        stopEncoders(request.getInt("displayId"));
                        resizeDisplay(request.getInt("displayId"), request.getInt("width"), request.getInt("height"));
                        send(output, new JSONObject().put("type", "resized"));
                    } else if (request.getString("type").equals("touch")) {
                        android.hardware.input.VirtualTouchscreen touchscreen = touchscreens.get(request.getInt("displayId"));
                        if (touchscreen == null) throw new IllegalArgumentException("应用触控已关闭");
                        interruptTouch(request.getInt("displayId"));
                        touchscreen.sendTouchEvent(TouchInput.builder(request.getInt("action"),
                                (float) request.getDouble("x"), (float) request.getDouble("y")).build());
                        send(output, new JSONObject().put("type", "touch"));
                    } else if (request.getString("type").equals("displayFrame")) {
                        ImageReader reader = displayReaders.get(request.getInt("displayId"));
                        if (reader == null) throw new IllegalArgumentException("应用显示已关闭");
                        send(output, encodeFrame(reader, request.optBoolean("native"), request.optString("since"), request.optBoolean("tiles")));
                    } else if (request.getString("type").equals("startMicrophone")) {
                        int id = request.optInt("displayId", 0);
                        VirtualDisplay target = id > 0 ? displays.get(id) : null;
                        String socketName = request.getString("socketName");
                        boolean wantShared = request.optBoolean("shared", false);
                        if (!socketName.matches("webadb-mic-[a-f0-9-]{36}")
                                || ((!wantShared || recordingSessionId <= 0) && target == null))
                            throw new IllegalArgumentException("无效的麦克风会话");
                        stopMicrophone();
                        int[] uids = resolveMicrophoneUids(request);
                        try {
                            if (wantShared && recordingSessionId > 0) {
                                try {
                                    microphone = new MicrophoneInput(
                                            device.createContext(),
                                            displayThread.getLooper(),
                                            recordingSessionId,
                                            uids,
                                            socketName);
                                    microphoneDisplayId = 0;
                                } catch (RuntimeException | LinkageError dualError) {
                                    if (target == null) throw dualError;
                                    microphone = new MicrophoneInput(device, target, socketName);
                                    microphoneDisplayId = id;
                                }
                            } else {
                                microphone = new MicrophoneInput(device, target, socketName);
                                microphoneDisplayId = id;
                            }
                        } catch (LinkageError error) {
                            throw new IllegalStateException("此 Android 系统不支持虚拟麦克风", error);
                        }
                        send(output, new JSONObject().put("type", "microphone")
                                .put("shared", microphone.isShared()));
                    } else if (request.getString("type").equals("updateMicrophone")) {
                        if (microphone != null && microphone.isShared()) {
                            microphone.updateUids(resolveMicrophoneUids(request));
                        }
                        send(output, new JSONObject().put("type", "microphone")
                                .put("shared", microphone != null && microphone.isShared()));
                    } else if (request.getString("type").equals("stopMicrophone")) {
                        stopMicrophone();
                        send(output, new JSONObject().put("type", "microphone"));
                    } else if (request.getString("type").equals("releaseDisplay")) {
                        int id = request.getInt("displayId");
                        stopEncoders(id); stopTouch(id);
                        if (microphone != null && !microphone.isShared() && id == microphoneDisplayId)
                            stopMicrophone();
                        android.hardware.input.VirtualTouchscreen touchscreen = touchscreens.remove(id);
                        if (touchscreen != null) touchscreen.close();
                        VirtualDisplay removed = displays.remove(id);
                        if (removed != null) removed.release();
                        discardReader(displayReaders.remove(id));
                        if (displays.isEmpty()) stopMicrophone();
                        send(output, new JSONObject().put("type", "released"));
                    } else if (request.getString("type").equals("authorizeCamera")) {
                        String packageName = request.getString("packageName");
                        if (!packageName.equals("com.android.chrome") || back == null)
                            throw new IllegalArgumentException("仅支持验收 Chrome 的虚拟相机授权");
                        Context target = device.createContext();
                        if (target.getDeviceId() <= 0 || target.getDeviceId() != device.getDeviceId())
                            throw new IllegalStateException("拒绝修改主设备权限");
                        android.content.pm.PackageManager permissions = target.getPackageManager();
                        permissions.grantRuntimePermission(packageName, android.Manifest.permission.CAMERA, android.os.UserHandle.of(0));
                        cameraPermissions.add(packageName);
                        send(output, new JSONObject().put("type", "authorized").put("deviceId", device.getDeviceId()));
                    } else if (request.getString("type").equals("imePolicy")) {
                        android.view.WindowManagerGlobal.getWindowManagerService().setDisplayImePolicy(
                                request.getInt("displayId"), request.getBoolean("local")
                                        ? android.view.WindowManager.DISPLAY_IME_POLICY_LOCAL
                                        : android.view.WindowManager.DISPLAY_IME_POLICY_HIDE);
                        send(output, new JSONObject().put("type", "imePolicy"));
                    } else if (request.getString("type").equals("elements")) {
                        send(output, automation.read(request.getInt("displayId")));
                    } else if (request.getString("type").equals("clickElement") || request.getString("type").equals("setText") || request.getString("type").equals("insertText")) {
                        send(output, automation.act(request));
                    } else if (request.getString("type").equals("key")) {
                        send(output, automation.key(request.getInt("displayId"), request.getInt("keyCode"), request.optInt("metaState", 0)));
                    } else throw new IllegalArgumentException("未知的显示命令");
                    } catch (Exception error) {
                        send(output, new JSONObject().put("type", "error").put("message", error.toString()));
                    }
                    continue;
                }
                if (length == -2) {
                    int flags = input.readInt();
                    int unitLength = input.readInt();
                    if (unitLength < 1 || unitLength > MAX_FRAME) throw new IllegalArgumentException("视频帧长度无效");
                    byte[] unit = new byte[unitLength];
                    input.readFully(unit);
                    boolean needKey;
                    try {
                        needKey = back == null || acceptVideo(unit, (flags & 1) != 0);
                    } catch (Exception error) {
                        send(output, new JSONObject().put("type", "error").put("message", "视频解码失败: " + error));
                        continue;
                    }
                    if (!needKey) frames++;
                    send(output, new JSONObject().put("type", "frame").put("frames", frames).put("keyframe", needKey));
                    continue;
                }
                if (length < 0 || length > MAX_FRAME) throw new IllegalArgumentException("输入帧长度无效");
                byte[] bytes = new byte[length];
                input.readFully(bytes);
                if (back != null && length > 0) {
                    try { acceptFrame(bytes); } catch (IllegalStateException error) {
                        // The camera failed, not the app windows that share this connection.
                        send(output, new JSONObject().put("type", "error").put("message", error.getMessage()));
                        continue;
                    }
                    frames++;
                }
                send(output, new JSONObject().put("type", "frame").put("frames", frames));
            }
        } catch (Throwable error) {
            error.printStackTrace();
            send(output, new JSONObject().put("type", "error").put("message", error.toString()));
        }
    }

    private void revokeCameraPermissions() {
        if (device != null && device.getDeviceId() > 0) {
            for (String packageName : cameraPermissions) {
                try { device.createContext().getPackageManager().revokeRuntimePermission(packageName,
                        android.Manifest.permission.CAMERA, android.os.UserHandle.of(0)); }
                catch (RuntimeException ignored) {}
            }
        }
        cameraPermissions.clear();
    }

    @Override public void close() {
        if (!closed.compareAndSet(false, true)) return;
        try { stopMicrophone(); } catch (RuntimeException ignored) {}
        stopEncoders(-1); stopTouch(-1);
        automation.close();
        revokeCameraPermissions();
        for (android.hardware.input.VirtualTouchscreen touchscreen : touchscreens.values()) {
            try { touchscreen.close(); } catch (RuntimeException ignored) {}
        }
        touchscreens.clear();
        for (VirtualDisplay current : displays.values()) {
            try { current.release(); } catch (RuntimeException ignored) {}
        }
        displays.clear();
        for (ImageReader reader : displayReaders.values()) discardReader(reader);
        displayReaders.clear();
        displayThread.quitSafely();
        try { releaseCameras(); } catch (RuntimeException ignored) {}
        if (renderer != null) renderer.close();
        if (device != null) { try { device.close(); } catch (RuntimeException ignored) {} }
        if (associationMac != null) {
            try { command("cmd", "companiondevice", "disassociate", "0", "com.android.shell", associationMac); }
            catch (Exception error) { System.err.println("Association cleanup: " + error); }
            associationMac = null;
        }
    }

    public static void main(String[] args) throws Exception {
        if ((args.length != 4 && args.length != 6) || !args[0].matches("webadb-camera-[a-f0-9-]{36}")
                || !(args[3].equals("camera") || args[3].equals("display"))) {
            throw new IllegalArgumentException("无效的摄像头启动参数");
        }
        int width = Integer.parseInt(args[1]);
        int height = Integer.parseInt(args[2]);
        int cameraWidth = args.length == 6 ? Integer.parseInt(args[4]) : 960;
        int cameraHeight = args.length == 6 ? Integer.parseInt(args[5]) : 1280;
        checkCameraSize(cameraWidth, cameraHeight);
        if (width < 320 || height < 320 || width > 2560 || height > 2560) {
            throw new IllegalArgumentException("应用显示尺寸无效");
        }
        Context context = Probe.context();
        new Thread(() -> {
            try {
                run(context, args[0], width, height, args[3].equals("camera"), cameraWidth, cameraHeight);
            } catch (Exception error) {
                error.printStackTrace();
                System.exit(1);
            }
            System.exit(0);
        }, "webadb-control").start();
        Looper.loop();
    }

    private static void run(Context context, String socketName, int width, int height,
            boolean withCamera, int cameraWidth, int cameraHeight) throws Exception {
        try (LocalServerSocket listener = new LocalServerSocket(socketName);
                CameraServer server = new CameraServer(context, cameraWidth, cameraHeight)) {
            Runtime.getRuntime().addShutdownHook(new Thread(server::close, "webadb-cleanup"));
            System.out.println("WEBADB_CAMERA_LISTENING");
            Thread watchdog = new Thread(() -> {
                try { Thread.sleep(20_000); listener.close(); } catch (Exception ignored) {}
            });
            watchdog.setDaemon(true);
            watchdog.start();
            try (LocalSocket socket = listener.accept()) { server.serve(socket, width, height, withCamera); }
        }
    }
}
