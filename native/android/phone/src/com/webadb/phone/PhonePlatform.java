package com.webadb.phone;

import android.app.Application;
import android.app.PendingIntent;
import android.content.AttributionSource;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.database.Cursor;
import android.net.Uri;
import android.os.BatteryManager;
import android.os.Binder;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.Parcel;
import android.os.ParcelFileDescriptor;
import android.os.Parcelable;
import android.os.Process;
import android.os.RemoteException;
import android.os.TelephonyServiceManager;
import android.telephony.SubscriptionInfo;
import android.telephony.SubscriptionManager;
import android.telephony.TelephonyFrameworkInitializer;
import android.telephony.TelephonyManager;
import android.telephony.ims.ImsManager;
import android.telephony.ims.ImsMmTelManager;
import android.telephony.ims.ImsReasonInfo;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.lang.reflect.Field;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.List;
import java.util.Set;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BiConsumer;
import java.util.function.Consumer;
import org.json.JSONObject;

/** Android 11–17 shell adapter running directly inside app_process (uid=2000). */
final class PhonePlatform {
    final Context context;
    final String callingPackage;
    final Object activityManager;
    final AttributionSource attribution;

    interface CursorReader<T> {
        T read(Cursor cursor) throws Exception;
    }

    PhonePlatform() throws Exception {
        this.context = createShellContext();
        this.callingPackage = context.getPackageName();
        this.attribution = Build.VERSION.SDK_INT >= 31
            ? context.getAttributionSource()
            : null;
        this.activityManager = Class.forName("android.app.ActivityManager")
            .getMethod("getService")
            .invoke(null);
    }

    private static void initSharedMemory() throws Exception {
        Class<?> memory;
        try {
            memory = Class.forName("com.android.internal.os.ApplicationSharedMemory");
        } catch (ClassNotFoundException absent) {
            return;
        }
        try {
            memory.getMethod("getInstance").invoke(null);
        } catch (InvocationTargetException missing) {
            memory.getMethod("setInstance", memory)
                .invoke(null, memory.getMethod("create").invoke(null));
        }
    }

    @SuppressWarnings("deprecation") // app_process has no framework-created main looper.
    private static void prepareShellLooper() {
        if (Looper.getMainLooper() == null) Looper.prepareMainLooper();
    }

    private static Context createShellContext() throws Exception {
        initSharedMemory();
        try {
            if (TelephonyFrameworkInitializer.getTelephonyServiceManager() == null) {
                TelephonyFrameworkInitializer.setTelephonyServiceManager(new TelephonyServiceManager());
            }
        } catch (LinkageError | SecurityException ignored) {}
        prepareShellLooper();
        Class<?> threadClass = Class.forName("android.app.ActivityThread");
        Object thread = threadClass.getMethod("systemMain").invoke(null);
        Context system = (Context) threadClass.getMethod("getSystemContext").invoke(thread);
        Context shell = system.createPackageContext("com.android.shell", 0);
        try {
            Field opPackage = shell.getClass().getDeclaredField("mOpPackageName");
            opPackage.setAccessible(true);
            opPackage.set(shell, "com.android.shell");
        } catch (Throwable ignored) {}
        if (Build.VERSION.SDK_INT >= 31) {
            try {
                Field attribution = shell.getClass().getDeclaredField("mAttributionSource");
                attribution.setAccessible(true);
                attribution.set(shell, new AttributionSource.Builder(Process.myUid())
                    .setPackageName("com.android.shell").build());
            } catch (Throwable ignored) {}
        }
        Application application = new Application();
        Method attach = Application.class.getDeclaredMethod("attach", Context.class);
        attach.setAccessible(true);
        attach.invoke(application, shell);
        try {
            Field packageInfo = shell.getClass().getDeclaredField("mPackageInfo");
            packageInfo.setAccessible(true);
            Object loadedPackage = packageInfo.get(shell);
            Field app = loadedPackage.getClass().getDeclaredField("mApplication");
            app.setAccessible(true);
            app.set(loadedPackage, application);
            Field initialApplication = threadClass.getDeclaredField("mInitialApplication");
            initialApplication.setAccessible(true);
            initialApplication.set(thread, application);
        } catch (Throwable ignored) {}
        return shell;
    }

    static Object getBinderService(String name, String stubClass) throws Exception {
        IBinder service = (IBinder) Class.forName("android.os.ServiceManager")
            .getMethod("getService", String.class)
            .invoke(null, name);
        if (service == null) return null;
        return Class.forName(stubClass).getMethod("asInterface", IBinder.class).invoke(null, service);
    }

    Object listenPreciseForSub(
        int subId,
        Consumer<int[]> changed,
        BiConsumer<Integer, Integer> disconnected,
        Consumer<ImsReasonInfo> imsDisconnected
    ) throws Exception {
        Class<?> listenerType = Class.forName("com.android.internal.telephony.IPhoneStateListener");
        Class<?> stub = Class.forName("com.android.internal.telephony.IPhoneStateListener$Stub");
        Field stateField = stub.getDeclaredField("TRANSACTION_onPreciseCallStateChanged");
        Field disconnectField = stub.getDeclaredField("TRANSACTION_onCallDisconnectCauseChanged");
        Field imsField = stub.getDeclaredField("TRANSACTION_onImsCallDisconnectCauseChanged");
        stateField.setAccessible(true);
        disconnectField.setAccessible(true);
        imsField.setAccessible(true);
        final int stateCode = stateField.getInt(null);
        final int disconnectCode = disconnectField.getInt(null);
        final int imsCode = imsField.getInt(null);

        Class<?> preciseType = Class.forName("android.telephony.PreciseCallState");
        final Parcelable.Creator<?> creator = (Parcelable.Creator<?>) preciseType.getField("CREATOR").get(null);
        final Method[] getters = new Method[5];
        String[] names = {
            "getRingingCallState",
            "getForegroundCallState",
            "getBackgroundCallState",
            "getDisconnectCause",
            "getPreciseDisconnectCause"
        };
        for (int i = 0; i < names.length; i++) getters[i] = preciseType.getMethod(names[i]);
        Handler handler = new Handler(Looper.getMainLooper());

        Binder binder = new Binder() {
            @Override protected boolean onTransact(int code, Parcel data, Parcel reply, int flags) throws RemoteException {
                if (code == INTERFACE_TRANSACTION) {
                    if (reply != null) reply.writeString(listenerType.getName());
                    return true;
                }
                if (code != stateCode && code != disconnectCode && code != imsCode) {
                    return super.onTransact(code, data, reply, flags);
                }
                data.enforceInterface(listenerType.getName());
                if (code == imsCode) {
                    ImsReasonInfo reason = data.readInt() == 0 ? null : ImsReasonInfo.CREATOR.createFromParcel(data);
                    if (reason != null) handler.post(() -> imsDisconnected.accept(reason));
                    return true;
                }
                if (code == disconnectCode) {
                    int cause = data.readInt();
                    int precise = data.readInt();
                    handler.post(() -> disconnected.accept(cause, precise));
                    return true;
                }
                try {
                    Object value = data.readInt() == 0 ? null : creator.createFromParcel(data);
                    if (value != null) {
                        int[] states = new int[5];
                        for (int i = 0; i < states.length; i++) states[i] = (Integer) getters[i].invoke(value);
                        handler.post(() -> changed.accept(states));
                    }
                } catch (Exception error) {
                    System.err.println("precise call callback: " + error);
                }
                return true;
            }
        };

        Object listener = Proxy.newProxyInstance(
            listenerType.getClassLoader(),
            new Class<?>[]{listenerType},
            (proxy, method, args) -> {
                if (method.getName().equals("asBinder")) return binder;
                if (method.getName().equals("toString")) return "WebAdbPreciseCallListener(" + subId + ")";
                if (method.getName().equals("hashCode")) return System.identityHashCode(proxy);
                if (method.getName().equals("equals")) return proxy == args[0];
                throw new UnsupportedOperationException(method.getName());
            }
        );

        Object registry = getBinderService("telephony.registry", "com.android.internal.telephony.ITelephonyRegistry$Stub");
        if (registry == null) throw new IllegalStateException("telephony.registry unavailable");
        Class<?> callback = Class.forName("android.telephony.TelephonyCallback");
        int[] events = {
            callback.getField("EVENT_PRECISE_CALL_STATE_CHANGED").getInt(null),
            callback.getField("EVENT_CALL_DISCONNECT_CAUSE_CHANGED").getInt(null),
            callback.getField("EVENT_IMS_CALL_DISCONNECT_CAUSE_CHANGED").getInt(null)
        };
        invokeRegistryListen(registry, listenerType, subId, listener, events);
        return listener;
    }

    void unlistenPreciseForSub(int subId, Object listener) {
        if (listener == null) return;
        try {
            Class<?> listenerType = Class.forName("com.android.internal.telephony.IPhoneStateListener");
            Object registry = getBinderService("telephony.registry", "com.android.internal.telephony.ITelephonyRegistry$Stub");
            if (registry != null) invokeRegistryListen(registry, listenerType, subId, listener, new int[0]);
        } catch (Exception ignored) {}
    }

    private void invokeRegistryListen(Object registry, Class<?> listenerType, int subId, Object listener, int[] events) throws Exception {
        for (Method m : registry.getClass().getMethods()) {
            if (!m.getName().equals("listenWithEventList")) continue;
            Class<?>[] p = m.getParameterTypes();
            if (p.length == 6 && p[0] == int.class && p[3] == listenerType) {
                m.invoke(registry, subId, callingPackage, null, listener, events, true);
                return;
            }
            if (p.length == 8 && p[0] == boolean.class && p[1] == boolean.class && p[2] == int.class && p[5] == listenerType) {
                m.invoke(registry, false, false, subId, callingPackage, null, listener, events, true);
                return;
            }
        }
        throw new NoSuchMethodException("ITelephonyRegistry.listenWithEventList");
    }

    @SuppressWarnings("unchecked")
    List<SubscriptionInfo> getAllSubscriptions(SubscriptionManager sm) {
        try {
            Object isub = getBinderService("isub", "com.android.internal.telephony.ISub$Stub");
            if (isub != null) {
                for (Method m : isub.getClass().getMethods()) {
                    if (!m.getName().equals("getAllSubInfoList")) continue;
                    Class<?>[] p = m.getParameterTypes();
                    if (p.length == 2 && p[0] == String.class && p[1] == String.class) {
                        List<SubscriptionInfo> list = (List<SubscriptionInfo>) m.invoke(isub, callingPackage, null);
                        if (list != null) return list;
                    }
                }
            }
        } catch (Throwable ignored) {}
        List<SubscriptionInfo> active = sm.getActiveSubscriptionInfoList();
        return active != null ? active : Collections.emptyList();
    }

    String[] readPhoneNumber(SubscriptionInfo info, boolean active, SubscriptionManager sm, TelephonyManager tm, Set<String> otherKnownNumbers) {
        int subId = info.getSubscriptionId();
        String stored = "";
        try {
            @SuppressWarnings("deprecation")
            String raw = info.getNumber();
            if (raw != null && !raw.trim().isEmpty()) stored = raw.trim();
        } catch (Throwable ignored) {}

        if (active) {
            if (Build.VERSION.SDK_INT >= 33) {
                try {
                    String num = sm.getPhoneNumber(subId);
                    if (num != null && !num.trim().isEmpty()) {
                        String clean = num.trim();
                        if (!stored.isEmpty() || otherKnownNumbers == null || !otherKnownNumbers.contains(clean)) {
                            return new String[]{clean, "subscription_manager"};
                        }
                    }
                } catch (Throwable ignored) {}
            }
            try {
                @SuppressWarnings("deprecation")
                String line1 = tm.createForSubscriptionId(subId).getLine1Number();
                if (line1 != null && !line1.trim().isEmpty()) {
                    String clean = line1.trim();
                    if (!stored.isEmpty() || otherKnownNumbers == null || !otherKnownNumbers.contains(clean)) {
                        return new String[]{clean, "line1"};
                    }
                }
            } catch (Throwable ignored) {}
        }
        if (!stored.isEmpty()) return new String[]{stored, "sub_info"};
        return new String[]{"", "none"};
    }

    static final class ImsStatus {
        Boolean imsRegistered;
        String imsRegistrationTech = "unknown";
        Boolean wifiCallingEnabled;
        Boolean wifiCallingRegistered;
    }

    ImsStatus queryImsStatus(int subId, boolean active) {
        ImsStatus out = new ImsStatus();
        if (!active) {
            out.imsRegistered = false;
            out.imsRegistrationTech = "none";
            out.wifiCallingRegistered = false;
            return out;
        }
        try {
            Object iphone = getBinderService("phone", "com.android.internal.telephony.ITelephony$Stub");
            if (iphone != null) {
                try {
                    Object reg = iphone.getClass().getMethod("isImsRegistered", int.class).invoke(iphone, subId);
                    if (reg instanceof Boolean) out.imsRegistered = (Boolean) reg;
                } catch (Throwable ignored) {}
                try {
                    Object tech = iphone.getClass().getMethod("getImsRegTechnologyForMmTel", int.class).invoke(iphone, subId);
                    if (tech instanceof Integer) {
                        switch ((Integer) tech) {
                            case 0: out.imsRegistrationTech = "lte"; break;
                            case 1: out.imsRegistrationTech = "iwlan"; break;
                            case 2: out.imsRegistrationTech = "cross_sim"; break;
                            case 3: out.imsRegistrationTech = "nr"; break;
                            case -1: out.imsRegistrationTech = "none"; break;
                            default: out.imsRegistrationTech = "unknown"; break;
                        }
                    }
                } catch (Throwable ignored) {}
            }
        } catch (Throwable ignored) {}
        try {
            ImsManager imsManager = context.getSystemService(ImsManager.class);
            if (imsManager != null) {
                ImsMmTelManager mmTel = imsManager.getImsMmTelManager(subId);
                if (mmTel != null) out.wifiCallingEnabled = mmTel.isVoWiFiSettingEnabled();
            }
        } catch (Throwable ignored) {}
        if (out.imsRegistered != null) {
            out.wifiCallingRegistered = Boolean.TRUE.equals(out.imsRegistered) && "iwlan".equals(out.imsRegistrationTech);
        }
        return out;
    }

    JSONObject queryBattery() {
        try {
            IntentFilter filter = new IntentFilter(Intent.ACTION_BATTERY_CHANGED);
            Intent battery = context.registerReceiver(null, filter);
            if (battery == null) return null;
            int level = battery.getIntExtra(BatteryManager.EXTRA_LEVEL, -1);
            int scale = battery.getIntExtra(BatteryManager.EXTRA_SCALE, 100);
            int status = battery.getIntExtra(BatteryManager.EXTRA_STATUS, -1);
            int plugged = battery.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0);
            int tempTenth = battery.getIntExtra(BatteryManager.EXTRA_TEMPERATURE, Integer.MIN_VALUE);
            int pct = (level >= 0 && scale > 0) ? Math.round((level * 100f) / scale) : -1;
            boolean charging = status == BatteryManager.BATTERY_STATUS_CHARGING;
            boolean full = status == BatteryManager.BATTERY_STATUS_FULL;
            String pluggedType = "none";
            if ((plugged & BatteryManager.BATTERY_PLUGGED_AC) != 0) pluggedType = "ac";
            else if ((plugged & BatteryManager.BATTERY_PLUGGED_USB) != 0) pluggedType = "usb";
            else if ((plugged & BatteryManager.BATTERY_PLUGGED_WIRELESS) != 0) pluggedType = "wireless";
            JSONObject obj = new JSONObject();
            obj.put("level", pct >= 0 ? pct : JSONObject.NULL);
            obj.put("charging", charging);
            obj.put("full", full);
            obj.put("plugged", plugged != 0);
            obj.put("pluggedType", pluggedType);
            if (tempTenth != Integer.MIN_VALUE) {
                obj.put("temperatureC", Math.round(tempTenth) / 10.0);
            }
            return obj;
        } catch (Throwable ignored) {
            return null;
        }
    }

    <T> T queryProvider(String authority, Uri uri, String[] columns, Bundle query, CursorReader<T> reader) throws Exception {
        IBinder token = new Binder();
        Object holder = activityManager.getClass()
            .getMethod("getContentProviderExternal", String.class, int.class, IBinder.class, String.class)
            .invoke(activityManager, authority, 0, token, "webadb-phone");
        if (holder == null) throw new IllegalStateException("ContentProvider unavailable: " + authority);
        try {
            Object provider = holder.getClass().getField("provider").get(holder);
            Cursor cursor;
            if (Build.VERSION.SDK_INT >= 31 && attribution != null) {
                Method method = provider.getClass().getMethod(
                    "query", AttributionSource.class, Uri.class, String[].class, Bundle.class,
                    Class.forName("android.os.ICancellationSignal"));
                cursor = (Cursor) method.invoke(provider, attribution, uri, columns, query, null);
            } else {
                Method method = provider.getClass().getMethod(
                    "query", String.class, String.class, Uri.class, String[].class, Bundle.class,
                    Class.forName("android.os.ICancellationSignal"));
                cursor = (Cursor) method.invoke(provider, callingPackage, null, uri, columns, query, null);
            }
            if (cursor == null) throw new IllegalStateException("Provider query returned null: " + authority);
            try (Cursor c = cursor) {
                return reader.read(c);
            }
        } finally {
            try {
                activityManager.getClass()
                    .getMethod("removeContentProviderExternalAsUser", String.class, IBinder.class, int.class)
                    .invoke(activityManager, authority, token, 0);
            } catch (Throwable ignored) {}
        }
    }

    PendingIntent receipt(BiConsumer<Intent, Integer> callback) throws Exception {
        Binder binder = new Binder() {
            @Override protected boolean onTransact(int code, Parcel data, Parcel reply, int flags) throws RemoteException {
                if (code == INTERFACE_TRANSACTION) {
                    if (reply != null) reply.writeString("android.content.IIntentSender");
                    return true;
                }
                if (code != FIRST_CALL_TRANSACTION) return super.onTransact(code, data, reply, flags);
                data.enforceInterface("android.content.IIntentSender");
                int result = data.readInt();
                Intent intent = data.readInt() == 0 ? null : Intent.CREATOR.createFromParcel(data);
                callback.accept(intent, result);
                return true;
            }
        };
        Class<?> type = Class.forName("android.content.IIntentSender");
        Object sender = Proxy.newProxyInstance(type.getClassLoader(), new Class<?>[]{type},
            (proxy, method, args) -> method.getName().equals("asBinder") ? binder : null);
        return (PendingIntent) PendingIntent.class.getConstructor(type).newInstance(sender);
    }

    Object receive(IntentFilter filter, BiConsumer<Intent, Integer> callback) throws Exception {
        Binder binder = new Binder() {
            @Override protected boolean onTransact(int code, Parcel data, Parcel reply, int flags) throws RemoteException {
                if (code == INTERFACE_TRANSACTION) {
                    if (reply != null) reply.writeString("android.content.IIntentReceiver");
                    return true;
                }
                if (code != FIRST_CALL_TRANSACTION) return super.onTransact(code, data, reply, flags);
                data.enforceInterface("android.content.IIntentReceiver");
                Intent intent = data.readInt() == 0 ? null : Intent.CREATOR.createFromParcel(data);
                int result = data.readInt();
                String resultData = data.readString();
                Bundle extras = data.readInt() == 0 ? null : Bundle.CREATOR.createFromParcel(data);
                boolean ordered = data.readInt() != 0;
                data.readInt();
                data.readInt();
                try {
                    if (intent != null) callback.accept(intent, result);
                } finally {
                    if (ordered) {
                        try {
                            activityManager.getClass()
                                .getMethod("finishReceiver", IBinder.class, int.class, String.class, Bundle.class, boolean.class, int.class)
                                .invoke(activityManager, this, result, resultData, extras, false, 0);
                        } catch (Exception ignored) {}
                    }
                }
                return true;
            }
        };
        Class<?> receiverType = Class.forName("android.content.IIntentReceiver");
        Object receiver = Proxy.newProxyInstance(receiverType.getClassLoader(), new Class<?>[]{receiverType},
            (proxy, method, args) -> method.getName().equals("asBinder") ? binder : null);
        activityManager.getClass().getMethod(
            "registerReceiverWithFeature",
            Class.forName("android.app.IApplicationThread"),
            String.class, String.class, String.class,
            receiverType, IntentFilter.class, String.class, int.class, int.class
        ).invoke(activityManager, null, callingPackage, null, "webadb-phone", receiver, filter, null, 0, 0);
        return receiver;
    }

    boolean isDeviceLocked() {
        try {
            android.app.KeyguardManager km = context.getSystemService(android.app.KeyguardManager.class);
            if (km == null) return false;
            return km.isDeviceSecure() && (km.isDeviceLocked() || km.isKeyguardLocked());
        } catch (Throwable ignored) {
            return true;
        }
    }

    boolean isKeyguardShowing() {
        try {
            android.app.KeyguardManager km = context.getSystemService(android.app.KeyguardManager.class);
            return km != null && km.isKeyguardLocked();
        } catch (Throwable ignored) {
            return false;
        }
    }

    boolean isScreenInteractive() {
        try {
            android.os.PowerManager pm = context.getSystemService(android.os.PowerManager.class);
            return pm != null && pm.isInteractive();
        } catch (Throwable ignored) {
            return true;
        }
    }

    boolean isAirplaneModeOn() {
        try {
            return android.provider.Settings.Global.getInt(
                context.getContentResolver(),
                android.provider.Settings.Global.AIRPLANE_MODE_ON,
                0
            ) != 0;
        } catch (Throwable ignored) {
            return false;
        }
    }

    void setAirplaneMode(boolean enabled) throws Exception {
        android.net.wifi.WifiManager wm = context.getSystemService(android.net.wifi.WifiManager.class);
        boolean wifiWasEnabled = wm != null && wm.isWifiEnabled();
        android.net.ConnectivityManager cm = context.getSystemService(android.net.ConnectivityManager.class);
        if (cm == null) throw new IllegalStateException("ConnectivityManager unavailable");
        cm.getClass().getMethod("setAirplaneMode", boolean.class).invoke(cm, enabled);
        if (enabled && wifiWasEnabled && wm != null) {
            try {
                Thread.sleep(600);
                @SuppressWarnings("deprecation")
                boolean ignored = wm.setWifiEnabled(true);
            } catch (Throwable ignored) {}
        }
    }

    static String dumpAudioPolicy() throws Exception {
        ParcelFileDescriptor[] pipe = ParcelFileDescriptor.createPipe();
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        AtomicReference<Exception> failure = new AtomicReference<>();
        Thread reader = new Thread(() -> {
            try (InputStream input = new ParcelFileDescriptor.AutoCloseInputStream(pipe[0])) {
                byte[] buffer = new byte[8192];
                int count;
                while ((count = input.read(buffer)) != -1) {
                    if (bytes.size() + count > 1048576) throw new IOException("Audio policy dump too large");
                    bytes.write(buffer, 0, count);
                }
            } catch (Exception error) {
                failure.set(error);
            }
        }, "telephony-policy-read");
        reader.setDaemon(true);
        reader.start();
        try {
            IBinder service = (IBinder) Class.forName("android.os.ServiceManager")
                .getMethod("getService", String.class)
                .invoke(null, "media.audio_policy");
            if (service == null) throw new IOException("Audio policy service unavailable");
            service.dumpAsync(pipe[1].getFileDescriptor(), new String[0]);
            pipe[1].close();
            reader.join(2000);
            if (reader.isAlive()) throw new IOException("Audio policy dump timeout");
            if (failure.get() != null) throw failure.get();
            return new String(bytes.toByteArray(), StandardCharsets.UTF_8);
        } finally {
            try { pipe[1].close(); } catch (Exception ignored) {}
            try { pipe[0].close(); } catch (Exception ignored) {}
        }
    }
}
