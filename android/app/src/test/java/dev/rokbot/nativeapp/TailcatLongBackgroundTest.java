package dev.rokbot.nativeapp;

import org.junit.Test;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class TailcatLongBackgroundTest {

    @Test
    public void longBackgroundForegroundReturn_alwaysFiresOnRecoveredWhenHealthy() {
        AtomicLong clock = new AtomicLong(1_000L);
        List<Runnable> immediateTasks = new ArrayList<>();
        AtomicInteger recoveredCount = new AtomicInteger(0);

        TailcatReconnectStateMachine sm = new TailcatReconnectStateMachine(
                clock::get,
                (delayMs, task) -> {
                    if (delayMs == 0L) {
                        immediateTasks.add(task);
                    }
                    return () -> {};
                },
                new TailcatReconnectStateMachine.Actions() {
                    @Override public boolean isPaired() { return true; }
                    @Override public boolean isTailcatEnabled() { return true; }
                    @Override public boolean hasActiveInternet() { return true; }
                    @Override public TailcatReconnectStateMachine.ProbeOutcome probeAndRecover() {
                        return new TailcatReconnectStateMachine.ProbeOutcome(true, false, "http://127.0.0.1:41234", false);
                    }
                    @Override public void onRecovered(boolean restarted, String localUrl, boolean portChanged) {
                        recoveredCount.incrementAndGet();
                    }
                    @Override public void onDirectNetworkRestored() {}
                    @Override public void onNetworkAvailabilityChanged(boolean hasInternet) {}
                }
        );

        // Initial foreground probe marks tunnel HEALTHY.
        sm.onAppForeground();
        drainImmediate(immediateTasks);
        assertEquals(0, recoveredCount.get());

        // Enter background for >= 30s, then resume foreground.
        sm.onAppBackground();
        clock.addAndGet(TailcatReconnectStateMachine.LONG_BACKGROUND_THRESHOLD_MS + 5_000L);
        sm.onAppForeground();
        drainImmediate(immediateTasks);

        assertEquals(1, recoveredCount.get());
        assertTrue(TailcatReconnectStateMachine.backoffDelayMs(0) <= 500L);
    }

    @Test
    public void consumeBackgroundElapsedMs_clearsTimestampSoRetriesDoNotLoopKill() {
        AtomicLong bgAt = new AtomicLong(10_000L);
        long first = TailcatManager.consumeBackgroundElapsedMs(bgAt, 45_000L);
        long second = TailcatManager.consumeBackgroundElapsedMs(bgAt, 50_000L);
        assertEquals(35_000L, first);
        assertEquals(0L, second);
        assertEquals(0L, bgAt.get());
    }

    @Test
    public void shouldBypassFreshTunnelGrace_protectsHealthyDialingTunnel() {
        assertFalse(TailcatManager.shouldBypassFreshTunnelGrace(false, 10_000L, 15_000L, true, ""));
        assertTrue(TailcatManager.shouldBypassFreshTunnelGrace(true, 10_000L, 15_000L, true, ""));
        assertTrue(TailcatManager.shouldBypassFreshTunnelGrace(false, 10_000L, 15_000L, false, ""));
        assertTrue(TailcatManager.shouldBypassFreshTunnelGrace(false, 10_000L, 15_000L, true, "dial failed"));
        assertTrue(TailcatManager.shouldBypassFreshTunnelGrace(false, 10_000L, 22_000L, true, ""));
    }

    @Test
    public void onForegroundResumed_whileProbingDoesNotQueueDuplicateProbe() {
        AtomicLong clock = new AtomicLong(1_000L);
        List<Runnable> immediateTasks = new ArrayList<>();
        AtomicInteger probeCount = new AtomicInteger(0);

        TailcatReconnectStateMachine sm = new TailcatReconnectStateMachine(
                clock::get,
                (delayMs, task) -> {
                    if (delayMs == 0L) {
                        immediateTasks.add(task);
                    }
                    return () -> {};
                },
                new TailcatReconnectStateMachine.Actions() {
                    @Override public boolean isPaired() { return true; }
                    @Override public boolean isTailcatEnabled() { return true; }
                    @Override public boolean hasActiveInternet() { return true; }
                    @Override public TailcatReconnectStateMachine.ProbeOutcome probeAndRecover() {
                        probeCount.incrementAndGet();
                        return new TailcatReconnectStateMachine.ProbeOutcome(true, false, "http://127.0.0.1:41234", false);
                    }
                    @Override public void onRecovered(boolean restarted, String localUrl, boolean portChanged) {}
                    @Override public void onDirectNetworkRestored() {}
                    @Override public void onNetworkAvailabilityChanged(boolean hasInternet) {}
                }
        );

        sm.onAppForeground();
        // Activity onResume fires immediately while onAppForeground probe is still queued/running.
        sm.onForegroundResumed();
        drainImmediate(immediateTasks);

        assertEquals(1, probeCount.get());
    }

    @Test
    public void canReuseHealthyProbe_reusesProbeCompletedAfterForegroundReturn() {
        // Probe happened BEFORE foreground return -> must not reuse for long/stale resume.
        assertFalse(TailcatManager.canReuseHealthyProbe(true, 9_500L, 10_000L, 10_200L, true, true));
        // Probe happened AFTER foreground return and within 2.5s -> reuse even for long/stale resume.
        assertTrue(TailcatManager.canReuseHealthyProbe(true, 10_100L, 10_000L, 10_600L, true, true));
        // Too old (> 2.5s) -> do not reuse.
        assertFalse(TailcatManager.canReuseHealthyProbe(true, 10_100L, 10_000L, 12_700L, true, true));
        // Non-stale recent probe within 1.5s -> reuse even without foreground return timestamp.
        assertTrue(TailcatManager.canReuseHealthyProbe(true, 10_000L, 0L, 11_200L, false, false));
        assertFalse(TailcatManager.canReuseHealthyProbe(false, 10_100L, 10_000L, 10_200L, false, false));
    }

    @Test
    public void transientPerStreamError_reusesReadyTunnelDuringGraceAndBackoffIncreases() {
        assertTrue(TailcatManager.isTransientPerStreamError("Destination connection failed"));
        assertFalse(TailcatManager.isTransientPerStreamError("relay unavailable"));
        assertFalse(TailcatManager.isTransientPerStreamError(""));

        // Ready tunnel with transient Destination connection failed stays reusable within grace (10s).
        assertTrue(TailcatManager.shouldReuseInGrace("ready", "Destination connection failed", true, 10_000L, 15_000L));
        assertFalse(TailcatManager.shouldReuseInGrace("ready", "Destination connection failed", true, 10_000L, 21_000L));
        // Non-transient error still bypasses grace immediately.
        assertFalse(TailcatManager.shouldReuseInGrace("ready", "relay unavailable", true, 10_000L, 10_500L));
        // Connecting state with empty error uses recovery/initial grace.
        assertTrue(TailcatManager.shouldReuseInGrace("connecting", "", false, 10_000L, 30_000L));
        assertFalse(TailcatManager.shouldReuseInGrace("connecting", "", true, 10_000L, 16_000L));

        assertEquals(0L, TailcatManager.computeResolverBackoffMs(0));
        assertEquals(500L, TailcatManager.computeResolverBackoffMs(1));
        assertEquals(1_000L, TailcatManager.computeResolverBackoffMs(2));
        assertEquals(10_000L, TailcatManager.computeResolverBackoffMs(6));

        // Tailcat-only connections must never be stranded even if preferTailcat=false globally.
        assertTrue(TailcatManager.shouldUseTailcatRoute(true, false, ""));
        assertTrue(TailcatManager.shouldUseTailcatRoute(true, false, null));
        assertFalse(TailcatManager.shouldUseTailcatRoute(true, false, "https://prokbot.cosfoc.com"));
        assertTrue(TailcatManager.shouldUseTailcatRoute(true, true, "https://prokbot.cosfoc.com"));
        assertFalse(TailcatManager.shouldUseTailcatRoute(false, true, ""));
    }

    private static void drainImmediate(List<Runnable> tasks) {
        while (!tasks.isEmpty()) {
            Runnable r = tasks.remove(0);
            r.run();
        }
    }
}
