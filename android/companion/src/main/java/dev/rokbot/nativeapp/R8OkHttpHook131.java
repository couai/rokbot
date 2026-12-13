package dev.rokbot.nativeapp;

import android.content.Context;
import android.util.Log;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.SynchronousQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

/**
 * Installs R8OkHttpInterceptor131 into R8-obfuscated OkHttp factories
 * (M9.g, rh.k, v9.a, tj.B0, th.k, vf.d, xj.a) in ai.x.grok.bot 1.31.0+ (build 3590).
 */
public final class R8OkHttpHook131 {
    private static final String TAG = "RokBotR8OkHttpHook131";
    private static volatile R8OkHttpInterceptor131 sInterceptor;
    private static volatile qm.B sHookedClient;
    private static volatile qm.B sHookedFsClient;
    private static final ExecutorService sSharedPool = new ThreadPoolExecutor(
            0, Integer.MAX_VALUE, 60L, TimeUnit.SECONDS, new SynchronousQueue<>(),
            r -> {
                Thread t = new Thread(r, "RokBotOkHttpDispatcher");
                t.setDaemon(false);
                return t;
            });
    private static final ExecutorService sNonShutdownExecutor = (ExecutorService) Proxy.newProxyInstance(
            R8OkHttpHook131.class.getClassLoader(),
            new Class<?>[]{ExecutorService.class},
            (proxy, method, args) -> {
                String name = method.getName();
                if ("shutdown".equals(name)) {
                    return null;
                }
                if ("shutdownNow".equals(name)) {
                    return Collections.emptyList();
                }
                if ("isShutdown".equals(name) || "isTerminated".equals(name)) {
                    return Boolean.FALSE;
                }
                if ("awaitTermination".equals(name)) {
                    return Boolean.TRUE;
                }
                return method.invoke(sSharedPool, args);
            });
    private static final java.util.Set<qm.B> sTrackedClients =
            Collections.synchronizedSet(Collections.newSetFromMap(new java.util.IdentityHashMap<>()));

    private R8OkHttpHook131() {}

    public static synchronized void install(Context context) {
        install(context, false);
    }

    public static synchronized void refresh(Context context) {
        install(context, true);
    }

    public static void evictConnections() {
        java.util.List<qm.B> snapshot = new java.util.ArrayList<>();
        qm.B primary = sHookedClient;
        qm.B fs = sHookedFsClient;
        if (primary != null) snapshot.add(primary);
        if (fs != null) snapshot.add(fs);
        synchronized (sTrackedClients) {
            snapshot.addAll(sTrackedClients);
        }
        for (qm.B client : snapshot) {
            evictConnectionPool(client);
        }
    }

    public static boolean isAvailable() {
        try {
            Class.forName("t8.f");
            Class.forName("oj.A");
            return false;
        } catch (Throwable ignored) {
        }
        try {
            Class.forName("M9.g");
            Class.forName("qm.B");
            return true;
        } catch (Throwable ignored) {
            return false;
        }
    }

    private static synchronized void install(Context context, boolean forceRefresh) {
        if (context == null) return;
        if (sInterceptor == null) {
            sInterceptor = new R8OkHttpInterceptor131(context.getApplicationContext());
        }
        try {
            Class<?> factoryCls = Class.forName("M9.g");
            Field bField = factoryCls.getDeclaredField("b");
            bField.setAccessible(true);
            Object current = bField.get(null);

            boolean alreadyInstalled = !forceRefresh
                    && current != null
                    && (current == sHookedClient || (current instanceof qm.B && hasOurInterceptor((qm.B) current)));
            if (alreadyInstalled) {
                if (current instanceof qm.B) {
                    sHookedClient = (qm.B) current;
                    sTrackedClients.add((qm.B) current);
                    installExecutorGuard((qm.B) current);
                }
            } else {
                if (forceRefresh && current instanceof qm.B) {
                    evictConnectionPool((qm.B) current);
                }
                qm.B.a builder;
                if (!forceRefresh && current instanceof qm.B) {
                    builder = ((qm.B) current).F();
                } else {
                    builder = new qm.B.a()
                            .f(15000L, TimeUnit.MILLISECONDS)
                            .h(new M9.l());
                }
                // Official M9.g.c() uses read/write timeouts (0 = infinite; JS BackendDeadlines
                // enforces per-RPC deadlines via AbortController).
                qm.B hooked = builder
                        .S(0L, TimeUnit.MILLISECONDS)
                        .T(0L, TimeUnit.MILLISECONDS)
                        .a(sInterceptor)
                        .c();
                installExecutorGuard(hooked);
                bField.set(null, hooked);
                sHookedClient = hooked;
                sTrackedClients.add(hooked);
                Log.i(TAG, (forceRefresh ? "Refreshed" : "Installed") + " R8 OkHttp interceptor on M9.g.b");
            }
        } catch (Throwable t) {
            Log.w(TAG, "Failed to install R8 OkHttp hook on M9.g", t);
        }

        // Also hook Expo FileSystem / module / standalone R8 qm.B fields that bypass M9.g.b.
        qm.B fsWrapped = wrapStaticClientField("rh.k", "a", forceRefresh);
        if (fsWrapped != null) {
            sHookedFsClient = fsWrapped;
        }
        wrapStaticClientField("expo.modules.filesystem.FileSystemDownloadTask", "k", forceRefresh);
        wrapStaticClientField("expo.modules.filesystem.FileSystemUploadTask", "h", forceRefresh);
        wrapStaticClientField("v9.a", "b", forceRefresh);
        wrapStaticClientField("v9.a", "c", forceRefresh);
        if (forceRefresh) {
            synchronized (sTrackedClients) {
                for (qm.B tracked : sTrackedClients) {
                    evictConnectionPool(tracked);
                    installExecutorGuard(tracked);
                }
            }
        }
    }

    private static qm.B wrapStaticClientField(String className, String fieldName, boolean forceRefresh) {
        try {
            Class<?> cls = Class.forName(className);
            Field f = cls.getDeclaredField(fieldName);
            f.setAccessible(true);
            Object current = f.get(null);
            if (current instanceof qm.B) {
                qm.B cur = (qm.B) current;
                if (forceRefresh) {
                    evictConnectionPool(cur);
                }
                if (hasOurInterceptor(cur)) {
                    installExecutorGuard(cur);
                    sTrackedClients.add(cur);
                    return cur;
                }
                qm.B wrapped = cur.F().a(sInterceptor).c();
                installExecutorGuard(wrapped);
                f.set(null, wrapped);
                sTrackedClients.add(wrapped);
                Log.i(TAG, "Wrapped standalone R8 OkHttpClient at " + className + "." + fieldName);
                return wrapped;
            }
        } catch (Throwable ignored) {}
        return null;
    }

    public static synchronized void hookReactContext(Context context, Object reactContext) {
        if (context == null || reactContext == null) return;
        install(context, false);
        try {
            java.util.IdentityHashMap<Object, Boolean> seen = new java.util.IdentityHashMap<>();
            scanAndWrapExpoClients(reactContext, 0, seen);
        } catch (Throwable ignored) {}
    }

    private static void scanAndWrapExpoClients(Object obj, int depth, java.util.IdentityHashMap<Object, Boolean> seen) {
        if (obj == null || depth > 5 || seen.containsKey(obj)) return;
        seen.put(obj, Boolean.TRUE);
        Class<?> cls = obj.getClass();
        String clsName = cls.getName();
        boolean allowPopulateNullClient = "rh.k".equals(clsName)
                || "tj.B0".equals(clsName)
                || "th.k".equals(clsName)
                || "v9.a".equals(clsName)
                || "vf.d".equals(clsName)
                || "xj.a".equals(clsName);
        for (Class<?> curCls = cls; curCls != null && curCls != Object.class; curCls = curCls.getSuperclass()) {
            for (Field f : curCls.getDeclaredFields()) {
                try {
                    if (java.lang.reflect.Modifier.isStatic(f.getModifiers())) continue;
                    f.setAccessible(true);
                    Object val = f.get(obj);
                    if (val instanceof qm.B) {
                        qm.B cur = (qm.B) val;
                        if (!hasOurInterceptor(cur)) {
                            qm.B wrapped = cur.F().a(sInterceptor).c();
                            installExecutorGuard(wrapped);
                            f.set(obj, wrapped);
                            sTrackedClients.add(wrapped);
                            Log.i(TAG, "Wrapped instance OkHttpClient at " + clsName + "." + f.getName());
                        }
                    } else if (val == null && allowPopulateNullClient
                            && f.getType() == qm.B.class && sHookedClient != null) {
                        f.set(obj, sHookedClient);
                        Log.i(TAG, "Populated null OkHttpClient at " + clsName + "." + f.getName());
                    } else if (val instanceof java.util.Map<?, ?>) {
                        for (Object mv : ((java.util.Map<?, ?>) val).values()) {
                            if (isInterestingExpoObject(mv)) {
                                scanAndWrapExpoClients(mv, depth + 1, seen);
                            }
                        }
                    } else if (val instanceof java.util.Collection<?>) {
                        for (Object cv : (java.util.Collection<?>) val) {
                            if (isInterestingExpoObject(cv)) {
                                scanAndWrapExpoClients(cv, depth + 1, seen);
                            }
                        }
                    } else if (isInterestingExpoObject(val)) {
                        scanAndWrapExpoClients(val, depth + 1, seen);
                    }
                } catch (Throwable ignored) {}
            }
        }
    }

    private static boolean isInterestingExpoObject(Object val) {
        if (val == null) return false;
        String n = val.getClass().getName();
        return n.startsWith("expo.modules.")
                || n.startsWith("com.facebook.react.")
                || n.startsWith("rh.")
                || n.startsWith("tj.")
                || n.startsWith("th.")
                || n.startsWith("v9.")
                || n.startsWith("vf.")
                || n.startsWith("xj.")
                || n.startsWith("M9.");
    }

    private static boolean hasOurInterceptor(qm.B client) {
        if (client == null) return false;
        try {
            Method m = qm.B.class.getMethod("C");
            Object res = m.invoke(client);
            if (res instanceof List<?>) {
                for (Object item : (List<?>) res) {
                    if (item instanceof R8OkHttpInterceptor131
                            || (item != null && R8OkHttpInterceptor131.class.getName().equals(item.getClass().getName()))) {
                        return true;
                    }
                }
            }
        } catch (Throwable ignored) {}
        try {
            Field f = qm.B.class.getDeclaredField("c");
            f.setAccessible(true);
            Object res = f.get(client);
            if (res instanceof List<?>) {
                for (Object item : (List<?>) res) {
                    if (item instanceof R8OkHttpInterceptor131) return true;
                }
            }
        } catch (Throwable ignored) {}
        return false;
    }

    private static void evictConnectionPool(qm.B client) {
        if (client == null) return;
        try {
            Object pool = qm.B.class.getMethod("q").invoke(client);
            if (pool != null) {
                pool.getClass().getMethod("a").invoke(pool);
            }
        } catch (Throwable ignored) {}
        try {
            Field poolField = qm.B.class.getDeclaredField("b");
            poolField.setAccessible(true);
            Object pool = poolField.get(client);
            if (pool != null) {
                pool.getClass().getMethod("a").invoke(pool);
            }
        } catch (Throwable ignored) {}
    }

    private static void installExecutorGuard(qm.B client) {
        if (client == null) return;
        try {
            Object dispatcher = null;
            try {
                dispatcher = qm.B.class.getMethod("d").invoke(client);
            } catch (Throwable ignored) {}
            if (dispatcher == null) {
                Field dispField = qm.B.class.getDeclaredField("a");
                dispField.setAccessible(true);
                dispatcher = dispField.get(client);
            }
            if (dispatcher == null) {
                Log.w(TAG, "Unable to guard Dispatcher executor: no dispatcher on " + callerHint());
                return;
            }
            Field execField = dispatcher.getClass().getDeclaredField("d");
            execField.setAccessible(true);
            if (execField.get(dispatcher) != sNonShutdownExecutor) {
                execField.set(dispatcher, sNonShutdownExecutor);
            }
        } catch (Throwable t) {
            Log.w(TAG, "Unable to guard Dispatcher executor on " + callerHint(), t);
        }
    }

    private static String callerHint() {
        Field primary = staticClientField("M9.g", "b");
        if (primary != null) {
            try {
                if (primary.get(null) instanceof qm.B) return "M9.g.b";
            } catch (Throwable ignored) {}
        }
        Field standalone = staticClientField("rh.k", "a");
        if (standalone != null) {
            try {
                if (standalone.get(null) instanceof qm.B) return "rh.k.a";
            } catch (Throwable ignored) {}
        }
        return "unknown client";
    }

    private static Field staticClientField(String className, String fieldName) {
        try {
            Field field = Class.forName(className).getDeclaredField(fieldName);
            field.setAccessible(true);
            return field;
        } catch (Throwable ignored) {
            return null;
        }
    }
}
