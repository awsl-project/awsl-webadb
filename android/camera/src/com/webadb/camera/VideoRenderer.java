package com.webadb.camera;

import android.graphics.Bitmap;
import android.graphics.SurfaceTexture;
import android.media.MediaCodec;
import android.media.MediaFormat;
import android.opengl.EGL14;
import android.opengl.EGLConfig;
import android.opengl.EGLContext;
import android.opengl.EGLDisplay;
import android.opengl.EGLSurface;
import android.opengl.GLES11Ext;
import android.opengl.GLES20;
import android.opengl.GLUtils;
import android.os.Handler;
import android.os.HandlerThread;
import android.view.Surface;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.FloatBuffer;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.Callable;
import java.util.concurrent.FutureTask;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;

/**
 * Renders the virtual camera picture with OpenGL. A source is either a still
 * bitmap (JPEG frames) or an H.264 stream decoded by MediaCodec into a
 * SurfaceTexture; the same texture is drawn into every camera stream surface.
 * Keeping one producer API (EGL) per surface lets the two sources switch freely.
 */
final class VideoRenderer implements AutoCloseable {
    private static final int NONE = 0, BITMAP = 1, VIDEO = 2;
    private static final String VERTEX =
            "attribute vec4 aPos; attribute vec4 aTex; uniform mat4 uTex; varying vec2 vTex;\n"
            + "void main() { gl_Position = aPos; vTex = (uTex * aTex).xy; }\n";
    private static final String FRAGMENT_2D =
            "precision mediump float; varying vec2 vTex; uniform sampler2D s;\n"
            + "void main() { gl_FragColor = texture2D(s, vTex); }\n";
    private static final String FRAGMENT_OES =
            "#extension GL_OES_EGL_image_external : require\n"
            + "precision mediump float; varying vec2 vTex; uniform samplerExternalOES s;\n"
            + "void main() { gl_FragColor = texture2D(s, vTex); }\n";
    private static final float[] FLIP_Y = {1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1, 0, 0, 1, 0, 1};

    private static final class Target {
        final Surface surface;
        final EGLSurface egl;
        long renderedFrame = -1;
        long requestedAt;
        boolean waiting;
        Target(Surface surface, EGLSurface egl) { this.surface = surface; this.egl = egl; }
    }

    private final HandlerThread thread = new HandlerThread("webadb-video");
    private final Handler handler;
    private long sourceFrame;
    private int configuredWidth;
    private int configuredHeight;
    private long sourceChangedAt;
    private final Map<String, Target> targets = new HashMap<>();
    private final float[] transform = new float[16];
    private final FloatBuffer quad;
    private EGLDisplay display = EGL14.EGL_NO_DISPLAY;
    private EGLContext context = EGL14.EGL_NO_CONTEXT;
    private EGLConfig config;
    private EGLSurface pbuffer = EGL14.EGL_NO_SURFACE;
    private int program2d, programOes, texture2d, textureOes;
    private SurfaceTexture surfaceTexture;
    private Surface decoderSurface;
    private int source = NONE;
    private int sourceWidth, sourceHeight;

    // Decoder state. The feeding thread only touches `decoder` and `inputs`.
    private volatile MediaCodec decoder;
    private final LinkedBlockingQueue<Integer> inputs = new LinkedBlockingQueue<>();
    private int videoWidth, videoHeight;
    private volatile boolean videoFailed;

    VideoRenderer() throws Exception {
        float[] vertices = {-1, -1, 0, 0, 1, -1, 1, 0, -1, 1, 0, 1, 1, 1, 1, 1};
        quad = ByteBuffer.allocateDirect(vertices.length * 4).order(ByteOrder.nativeOrder()).asFloatBuffer();
        quad.put(vertices).position(0);
        thread.start();
        handler = new Handler(thread.getLooper());
        try {
            call(() -> { setup(); return null; });
        } catch (Exception error) {
            thread.quitSafely();
            throw error;
        }
    }

    private <T> T call(Callable<T> work) throws Exception {
        if (Thread.currentThread() == thread) return work.call();
        FutureTask<T> task = new FutureTask<>(work);
        if (!handler.post(task)) throw new IllegalStateException("视频渲染线程已停止");
        try {
            return task.get(5, TimeUnit.SECONDS);
        } catch (java.util.concurrent.ExecutionException error) {
            Throwable cause = error.getCause();
            if (cause instanceof Exception) throw (Exception) cause;
            throw new IllegalStateException(cause);
        }
    }

    private void post(Runnable work) {
        handler.post(() -> {
            try { work.run(); } catch (RuntimeException error) { System.err.println("Camera render: " + error); }
        });
    }

    private void setup() {
        display = EGL14.eglGetDisplay(EGL14.EGL_DEFAULT_DISPLAY);
        int[] version = new int[2];
        if (!EGL14.eglInitialize(display, version, 0, version, 1)) throw new IllegalStateException("EGL 初始化失败");
        int[] attributes = {
                EGL14.EGL_RED_SIZE, 8, EGL14.EGL_GREEN_SIZE, 8, EGL14.EGL_BLUE_SIZE, 8, EGL14.EGL_ALPHA_SIZE, 8,
                EGL14.EGL_RENDERABLE_TYPE, EGL14.EGL_OPENGL_ES2_BIT,
                EGL14.EGL_SURFACE_TYPE, EGL14.EGL_WINDOW_BIT | EGL14.EGL_PBUFFER_BIT,
                EGL14.EGL_NONE};
        EGLConfig[] configs = new EGLConfig[1];
        int[] count = new int[1];
        if (!EGL14.eglChooseConfig(display, attributes, 0, configs, 0, 1, count, 0) || count[0] < 1)
            throw new IllegalStateException("没有可用的 EGL 配置");
        config = configs[0];
        context = EGL14.eglCreateContext(display, config, EGL14.EGL_NO_CONTEXT,
                new int[] {EGL14.EGL_CONTEXT_CLIENT_VERSION, 2, EGL14.EGL_NONE}, 0);
        if (context == EGL14.EGL_NO_CONTEXT) throw new IllegalStateException("无法创建 EGL 上下文");
        pbuffer = EGL14.eglCreatePbufferSurface(display, config,
                new int[] {EGL14.EGL_WIDTH, 1, EGL14.EGL_HEIGHT, 1, EGL14.EGL_NONE}, 0);
        makeCurrent(pbuffer);
        program2d = program(FRAGMENT_2D);
        programOes = program(FRAGMENT_OES);
        int[] textures = new int[2];
        GLES20.glGenTextures(2, textures, 0);
        texture2d = textures[0];
        textureOes = textures[1];
        GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, texture2d);
        filter(GLES20.GL_TEXTURE_2D);
        GLES20.glBindTexture(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, textureOes);
        filter(GLES11Ext.GL_TEXTURE_EXTERNAL_OES);
        surfaceTexture = new SurfaceTexture(textureOes);
        surfaceTexture.setOnFrameAvailableListener(texture -> onVideoFrame(), handler);
        decoderSurface = new Surface(surfaceTexture);
    }

    private static void filter(int target) {
        GLES20.glTexParameteri(target, GLES20.GL_TEXTURE_MIN_FILTER, GLES20.GL_LINEAR);
        GLES20.glTexParameteri(target, GLES20.GL_TEXTURE_MAG_FILTER, GLES20.GL_LINEAR);
        GLES20.glTexParameteri(target, GLES20.GL_TEXTURE_WRAP_S, GLES20.GL_CLAMP_TO_EDGE);
        GLES20.glTexParameteri(target, GLES20.GL_TEXTURE_WRAP_T, GLES20.GL_CLAMP_TO_EDGE);
    }

    private static int shader(int type, String code) {
        int shader = GLES20.glCreateShader(type);
        GLES20.glShaderSource(shader, code);
        GLES20.glCompileShader(shader);
        int[] ok = new int[1];
        GLES20.glGetShaderiv(shader, GLES20.GL_COMPILE_STATUS, ok, 0);
        if (ok[0] == 0) throw new IllegalStateException("着色器编译失败: " + GLES20.glGetShaderInfoLog(shader));
        return shader;
    }

    private static int program(String fragment) {
        int program = GLES20.glCreateProgram();
        GLES20.glAttachShader(program, shader(GLES20.GL_VERTEX_SHADER, VERTEX));
        GLES20.glAttachShader(program, shader(GLES20.GL_FRAGMENT_SHADER, fragment));
        GLES20.glBindAttribLocation(program, 0, "aPos");
        GLES20.glBindAttribLocation(program, 1, "aTex");
        GLES20.glLinkProgram(program);
        int[] ok = new int[1];
        GLES20.glGetProgramiv(program, GLES20.GL_LINK_STATUS, ok, 0);
        if (ok[0] == 0) throw new IllegalStateException("着色器链接失败: " + GLES20.glGetProgramInfoLog(program));
        return program;
    }

    private void makeCurrent(EGLSurface surface) {
        if (!EGL14.eglMakeCurrent(display, surface, surface, context))
            throw new IllegalStateException("EGL 切换失败: 0x" + Integer.toHexString(EGL14.eglGetError()));
    }

    // ---- camera stream surfaces -------------------------------------------------

    /** Throws when the surface cannot be drawn on. */
    void attach(String key, Surface surface) throws Exception {
        call(() -> {
            detachNow(key);
            EGLSurface egl = EGL14.eglCreateWindowSurface(display, config, surface,
                    new int[] {EGL14.EGL_NONE}, 0);
            if (egl == EGL14.EGL_NO_SURFACE)
                throw new IllegalStateException("无法绑定摄像头画面: 0x" + Integer.toHexString(EGL14.eglGetError()));
            Target target = new Target(surface, egl);
            targets.put(key, target);
            handler.post(() -> {
                try { if (targets.get(key) == target) render(target); }
                catch (RuntimeException error) { System.err.println("Camera render: " + error); }
            });
            return null;
        });
    }

    void detach(String key) throws Exception {
        call(() -> { detachNow(key); return null; });
    }

    void detachAll() throws Exception {
        call(() -> {
            for (String key : targets.keySet().toArray(new String[0])) detachNow(key);
            return null;
        });
    }

    private void detachNow(String key) {
        Target target = targets.remove(key);
        if (target == null) return;
        makeCurrent(pbuffer);
        EGL14.eglDestroySurface(display, target.egl);
    }

    /** A capture request: re-post the latest picture unless one was just sent. */
    /**
     * Answers one capture request with the newest picture. Rendering per request instead of per
     * source frame keeps a fast source from filling the camera's queue with old frames.
     */
    void request(String key) {
        post(() -> {
            Target target = targets.get(key);
            if (target == null) return;
            target.requestedAt = System.nanoTime();
            // A still picture has nothing newer to wait for.
            boolean live = target.requestedAt - sourceChangedAt < 500_000_000L;
            if (!live || target.renderedFrame != sourceFrame) { render(target); return; }
            if (target.waiting) return;
            target.waiting = true;
            // Repeat the last picture when the source is slower than the camera app.
            handler.postDelayed(() -> {
                try {
                    if (target.waiting && targets.get(key) == target) render(target);
                } catch (RuntimeException error) { System.err.println("Camera render: " + error); }
            }, 40);
        });
    }

    void renderAll() throws Exception {
        call(() -> { renderAllNow(); return null; });
    }

    private void renderAllNow() {
        for (Target target : targets.values().toArray(new Target[0])) render(target);
    }

    private void render(Target target) {
        if (!target.surface.isValid()) return;
        makeCurrent(target.egl);
        int[] size = new int[2];
        EGL14.eglQuerySurface(display, target.egl, EGL14.EGL_WIDTH, size, 0);
        EGL14.eglQuerySurface(display, target.egl, EGL14.EGL_HEIGHT, size, 1);
        GLES20.glViewport(0, 0, size[0], size[1]);
        GLES20.glClearColor(0, 0, 0, 1);
        GLES20.glClear(GLES20.GL_COLOR_BUFFER_BIT);
        if (source != NONE && sourceWidth > 0 && sourceHeight > 0) {
            float scale = Math.min((float) size[0] / sourceWidth, (float) size[1] / sourceHeight);
            int width = Math.round(sourceWidth * scale);
            int height = Math.round(sourceHeight * scale);
            GLES20.glViewport((size[0] - width) / 2, (size[1] - height) / 2, width, height);
            boolean video = source == VIDEO;
            int program = video ? programOes : program2d;
            GLES20.glUseProgram(program);
            GLES20.glActiveTexture(GLES20.GL_TEXTURE0);
            GLES20.glBindTexture(video ? GLES11Ext.GL_TEXTURE_EXTERNAL_OES : GLES20.GL_TEXTURE_2D,
                    video ? textureOes : texture2d);
            GLES20.glUniform1i(GLES20.glGetUniformLocation(program, "s"), 0);
            GLES20.glUniformMatrix4fv(GLES20.glGetUniformLocation(program, "uTex"), 1, false,
                    video ? transform : FLIP_Y, 0);
            quad.position(0);
            GLES20.glVertexAttribPointer(0, 2, GLES20.GL_FLOAT, false, 16, quad);
            GLES20.glEnableVertexAttribArray(0);
            quad.position(2);
            GLES20.glVertexAttribPointer(1, 2, GLES20.GL_FLOAT, false, 16, quad);
            GLES20.glEnableVertexAttribArray(1);
            GLES20.glDrawArrays(GLES20.GL_TRIANGLE_STRIP, 0, 4);
        }
        EGL14.eglSwapBuffers(display, target.egl);
        target.renderedFrame = sourceFrame;
        target.waiting = false;
    }

    // ---- sources ----------------------------------------------------------------

    /** Shows a still picture; stops any running video decoder. */
    void showBitmap(Bitmap bitmap) throws Exception {
        call(() -> {
            stopDecoderNow();
            if (bitmap == null) {
                source = NONE;
            } else {
                makeCurrent(pbuffer);
                GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, texture2d);
                GLUtils.texImage2D(GLES20.GL_TEXTURE_2D, 0, bitmap, 0);
                source = BITMAP;
                sourceWidth = bitmap.getWidth();
                sourceHeight = bitmap.getHeight();
            }
            showNewFrame();
            return null;
        });
    }

    void clear() throws Exception {
        call(() -> { stopDecoderNow(); source = NONE; return null; });
    }

    private void showNewFrame() {
        sourceFrame++;
        sourceChangedAt = System.nanoTime();
        for (Target target : targets.values().toArray(new Target[0]))
            // A target without recent requests is not paced by them, so push every frame.
            if (target.waiting || sourceChangedAt - target.requestedAt > 500_000_000L) render(target);
    }

    private void onVideoFrame() {
        // Always consume, even a leftover from a stopped decoder: an unread buffer would
        // block the queue and freeze the next video source.
        makeCurrent(pbuffer);
        surfaceTexture.updateTexImage();
        if (decoder == null) return;
        surfaceTexture.getTransformMatrix(transform);
        source = VIDEO;
        sourceWidth = videoWidth;
        sourceHeight = videoHeight;
        showNewFrame();
    }

    /**
     * Queues one H.264 access unit (Annex B). Returns true when the sender must
     * provide a key frame before more pictures can be decoded.
     */
    boolean feed(byte[] unit, boolean key, int width, int height) throws Exception {
        if (videoFailed) {
            videoFailed = false;
            call(() -> { stopDecoderNow(); return null; });
        }
        MediaCodec codec = decoder;
        if (codec == null || (key && (width != configuredWidth || height != configuredHeight))) {
            if (!key) return true;
            byte[][] sets = parameterSets(unit);
            if (sets[0] == null || sets[1] == null) throw new IllegalArgumentException("关键帧缺少 SPS/PPS");
            codec = call(() -> startDecoderNow(sets[0], sets[1], width, height));
        }
        Integer index = inputs.poll(300, TimeUnit.MILLISECONDS);
        if (index == null) return true; // decoder is behind; drop and resync on a key frame
        try {
            ByteBuffer buffer = codec.getInputBuffer(index);
            if (buffer == null || buffer.capacity() < unit.length) {
                codec.queueInputBuffer(index, 0, 0, 0, 0);
                return true;
            }
            buffer.clear();
            buffer.put(unit);
            codec.queueInputBuffer(index, 0, unit.length, System.nanoTime() / 1000,
                    key ? MediaCodec.BUFFER_FLAG_KEY_FRAME : 0);
            return false;
        } catch (IllegalStateException stopped) {
            return true; // decoder was replaced or stopped meanwhile (camera reconfigured)
        }
    }

    private MediaCodec startDecoderNow(byte[] sps, byte[] pps, int width, int height) throws Exception {
        stopDecoderNow();
        MediaFormat format = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, width, height);
        format.setByteBuffer("csd-0", ByteBuffer.wrap(sps));
        format.setByteBuffer("csd-1", ByteBuffer.wrap(pps));
        format.setInteger(MediaFormat.KEY_MAX_WIDTH, 1920);
        format.setInteger(MediaFormat.KEY_MAX_HEIGHT, 1920);
        format.setInteger(MediaFormat.KEY_LOW_LATENCY, 1);
        format.setInteger(MediaFormat.KEY_PRIORITY, 0);
        format.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, CameraServer.MAX_FRAME);
        MediaCodec codec = MediaCodec.createDecoderByType(MediaFormat.MIMETYPE_VIDEO_AVC);
        codec.setCallback(new MediaCodec.Callback() {
            @Override public void onInputBufferAvailable(MediaCodec c, int index) {
                if (c == decoder) inputs.offer(index);
            }
            @Override public void onOutputBufferAvailable(MediaCodec c, int index, MediaCodec.BufferInfo info) {
                if (c != decoder) return;
                try { c.releaseOutputBuffer(index, info.size > 0); } catch (IllegalStateException ignored) {}
            }
            @Override public void onError(MediaCodec c, MediaCodec.CodecException error) {
                System.err.println("Camera decoder: " + error);
                if (c == decoder) videoFailed = true;
            }
            @Override public void onOutputFormatChanged(MediaCodec c, MediaFormat format) {
                // WebRTC sources pick their own size and may change it with the network.
                if (c != decoder) return;
                boolean crop = format.containsKey("crop-right") && format.containsKey("crop-bottom");
                videoWidth = crop ? format.getInteger("crop-right") - format.getInteger("crop-left") + 1
                        : format.getInteger(MediaFormat.KEY_WIDTH);
                videoHeight = crop ? format.getInteger("crop-bottom") - format.getInteger("crop-top") + 1
                        : format.getInteger(MediaFormat.KEY_HEIGHT);
            }
        }, handler);
        surfaceTexture.setDefaultBufferSize(width, height);
        try {
            codec.configure(format, decoderSurface, null, 0);
            inputs.clear();
            configuredWidth = videoWidth = width;
            configuredHeight = videoHeight = height;
            decoder = codec;
            codec.start();
        } catch (Exception error) {
            decoder = null;
            codec.release();
            throw error;
        }
        return codec;
    }

    private void stopDecoderNow() {
        MediaCodec codec = decoder;
        decoder = null;
        inputs.clear();
        if (codec == null) return;
        try { codec.stop(); } catch (RuntimeException ignored) {}
        codec.release();
    }

    /** Extracts the SPS and PPS NAL units (with start codes) from an Annex B access unit. */
    static byte[][] parameterSets(byte[] unit) {
        byte[][] result = new byte[2][];
        int start = nextStart(unit, 0);
        while (start >= 0) {
            int payload = start + (unit[start + 2] == 1 ? 3 : 4);
            int next = payload < unit.length ? nextStart(unit, payload) : -1;
            int end = next < 0 ? unit.length : next;
            if (payload < end) {
                int type = unit[payload] & 0x1f;
                if ((type == 7 || type == 8) && result[type - 7] == null) {
                    byte[] nal = new byte[4 + end - payload];
                    nal[3] = 1;
                    System.arraycopy(unit, payload, nal, 4, end - payload);
                    result[type - 7] = nal;
                }
            }
            start = next;
        }
        return result;
    }

    private static int nextStart(byte[] data, int from) {
        for (int i = from; i + 2 < data.length; i++) {
            if (data[i] == 0 && data[i + 1] == 0) {
                if (data[i + 2] == 1) return i;
                if (i + 3 < data.length && data[i + 2] == 0 && data[i + 3] == 1) return i;
            }
        }
        return -1;
    }

    @Override public void close() {
        try {
            call(() -> {
                stopDecoderNow();
                for (String key : targets.keySet().toArray(new String[0])) detachNow(key);
                if (decoderSurface != null) decoderSurface.release();
                if (surfaceTexture != null) surfaceTexture.release();
                EGL14.eglMakeCurrent(display, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_CONTEXT);
                if (pbuffer != EGL14.EGL_NO_SURFACE) EGL14.eglDestroySurface(display, pbuffer);
                if (context != EGL14.EGL_NO_CONTEXT) EGL14.eglDestroyContext(display, context);
                EGL14.eglTerminate(display);
                return null;
            });
        } catch (Exception error) {
            System.err.println("Camera render close: " + error);
        } finally {
            thread.quitSafely();
        }
    }
}
