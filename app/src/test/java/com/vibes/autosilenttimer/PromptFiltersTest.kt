package com.vibes.autosilenttimer

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Calendar
import java.util.TimeZone

/**
 * Pure-JVM unit tests for prompt suppression, Wi-Fi retraction, progress math,
 * and calendar-day resume formatting helpers.
 */
class PromptFiltersTest {

    @Test
    fun isWithinCorrelationWindow_rejectsZeroTimestampsAndNegativeWindow() {
        assertFalse(isWithinCorrelationWindow(0L, 1_000L, WIFI_CORRELATION_WINDOW_MS))
        assertFalse(isWithinCorrelationWindow(1_000L, 0L, WIFI_CORRELATION_WINDOW_MS))
        assertFalse(isWithinCorrelationWindow(0L, 0L, WIFI_CORRELATION_WINDOW_MS))
        assertFalse(isWithinCorrelationWindow(1_000L, 1_000L, -1L))
    }

    @Test
    fun isWithinCorrelationWindow_isSymmetricAndInclusiveAtBoundary() {
        assertTrue(isWithinCorrelationWindow(5_000L, 4_000L, 1_000L))
        assertTrue(isWithinCorrelationWindow(4_000L, 5_000L, 1_000L))
        assertTrue(isWithinCorrelationWindow(5_000L, 5_000L, 0L))
        assertFalse(isWithinCorrelationWindow(5_001L, 4_000L, 1_000L))
        assertFalse(isWithinCorrelationWindow(4_000L, 5_001L, 1_000L))
    }

    @Test
    fun evaluatePromptSuppression_respectsScreenOffSetting() {
        val suppressed = evaluatePromptSuppression(
            onlyWhenScreenOn = true,
            screenInteractiveAtChange = false,
            dndChangedRecently = false,
            dndActive = false,
            skipWifiRoutines = false,
            ringerChangedAtMs = 10_000L,
            lastWifiTransitionAtMs = 0L
        )
        assertEquals(PromptSuppressionReason.SCREEN_OFF, suppressed)

        val allowed = evaluatePromptSuppression(
            onlyWhenScreenOn = false,
            screenInteractiveAtChange = false,
            dndChangedRecently = false,
            dndActive = false,
            skipWifiRoutines = false,
            ringerChangedAtMs = 10_000L,
            lastWifiTransitionAtMs = 0L
        )
        assertEquals(PromptSuppressionReason.NONE, allowed)
    }

    @Test
    fun evaluatePromptSuppression_requiresBothRecentDndTransitionAndActiveFilter() {
        val activeAndRecent = evaluatePromptSuppression(
            onlyWhenScreenOn = true,
            screenInteractiveAtChange = true,
            dndChangedRecently = true,
            dndActive = true,
            skipWifiRoutines = false,
            ringerChangedAtMs = 10_000L,
            lastWifiTransitionAtMs = 0L
        )
        assertEquals(PromptSuppressionReason.DND_ACTIVE, activeAndRecent)

        val activeAndStale = evaluatePromptSuppression(
            onlyWhenScreenOn = true,
            screenInteractiveAtChange = true,
            dndChangedRecently = false,
            dndActive = true,
            skipWifiRoutines = false,
            ringerChangedAtMs = 10_000L,
            lastWifiTransitionAtMs = 0L
        )
        assertEquals(PromptSuppressionReason.NONE, activeAndStale)

        val inactiveAndRecent = evaluatePromptSuppression(
            onlyWhenScreenOn = true,
            screenInteractiveAtChange = true,
            dndChangedRecently = true,
            dndActive = false,
            skipWifiRoutines = false,
            ringerChangedAtMs = 10_000L,
            lastWifiTransitionAtMs = 0L
        )
        assertEquals(PromptSuppressionReason.NONE, inactiveAndRecent)
    }

    @Test
    fun evaluatePromptSuppression_handlesWifiCorrelationAndDisableFlag() {
        val wifiBefore = evaluatePromptSuppression(
            onlyWhenScreenOn = true,
            screenInteractiveAtChange = true,
            dndChangedRecently = false,
            dndActive = false,
            skipWifiRoutines = true,
            ringerChangedAtMs = 10_000L,
            lastWifiTransitionAtMs = 9_000L
        )
        assertEquals(PromptSuppressionReason.WIFI_TRANSITION, wifiBefore)

        val wifiAfter = evaluatePromptSuppression(
            onlyWhenScreenOn = true,
            screenInteractiveAtChange = true,
            dndChangedRecently = false,
            dndActive = false,
            skipWifiRoutines = true,
            ringerChangedAtMs = 10_000L,
            lastWifiTransitionAtMs = 11_000L
        )
        assertEquals(PromptSuppressionReason.WIFI_TRANSITION, wifiAfter)

        val outsideWindow = evaluatePromptSuppression(
            onlyWhenScreenOn = true,
            screenInteractiveAtChange = true,
            dndChangedRecently = false,
            dndActive = false,
            skipWifiRoutines = true,
            ringerChangedAtMs = 10_000L,
            lastWifiTransitionAtMs = 11_001L
        )
        assertEquals(PromptSuppressionReason.NONE, outsideWindow)

        val disabled = evaluatePromptSuppression(
            onlyWhenScreenOn = true,
            screenInteractiveAtChange = true,
            dndChangedRecently = false,
            dndActive = false,
            skipWifiRoutines = false,
            ringerChangedAtMs = 10_000L,
            lastWifiTransitionAtMs = 10_000L
        )
        assertEquals(PromptSuppressionReason.NONE, disabled)

        val missingTimestamp = evaluatePromptSuppression(
            onlyWhenScreenOn = true,
            screenInteractiveAtChange = true,
            dndChangedRecently = false,
            dndActive = false,
            skipWifiRoutines = true,
            ringerChangedAtMs = 10_000L,
            lastWifiTransitionAtMs = 0L
        )
        assertEquals(PromptSuppressionReason.NONE, missingTimestamp)
    }

    @Test
    fun evaluatePromptSuppression_appliesPriorityOrder() {
        val screenWinsOverAll = evaluatePromptSuppression(
            onlyWhenScreenOn = true,
            screenInteractiveAtChange = false,
            dndChangedRecently = true,
            dndActive = true,
            skipWifiRoutines = true,
            ringerChangedAtMs = 10_000L,
            lastWifiTransitionAtMs = 10_000L
        )
        assertEquals(PromptSuppressionReason.SCREEN_OFF, screenWinsOverAll)

        val dndWinsOverWifi = evaluatePromptSuppression(
            onlyWhenScreenOn = true,
            screenInteractiveAtChange = true,
            dndChangedRecently = true,
            dndActive = true,
            skipWifiRoutines = true,
            ringerChangedAtMs = 10_000L,
            lastWifiTransitionAtMs = 10_000L
        )
        assertEquals(PromptSuppressionReason.DND_ACTIVE, dndWinsOverWifi)
    }

    @Test
    fun shouldRetractPromptForWifi_retractsOnlyUndecidedPromptWithinWindow() {
        assertTrue(
            shouldRetractPromptForWifi(
                skipWifiRoutines = true,
                hasCommittedTimer = false,
                lastSilenceAtMs = 10_000L,
                wifiTransitionAtMs = 11_000L
            )
        )
        assertFalse(
            shouldRetractPromptForWifi(
                skipWifiRoutines = true,
                hasCommittedTimer = true,
                lastSilenceAtMs = 10_000L,
                wifiTransitionAtMs = 10_500L
            )
        )
        assertFalse(
            shouldRetractPromptForWifi(
                skipWifiRoutines = false,
                hasCommittedTimer = false,
                lastSilenceAtMs = 10_000L,
                wifiTransitionAtMs = 10_500L
            )
        )
        assertFalse(
            shouldRetractPromptForWifi(
                skipWifiRoutines = true,
                hasCommittedTimer = false,
                lastSilenceAtMs = 0L,
                wifiTransitionAtMs = 10_500L
            )
        )
        assertFalse(
            shouldRetractPromptForWifi(
                skipWifiRoutines = true,
                hasCommittedTimer = false,
                lastSilenceAtMs = 10_000L,
                wifiTransitionAtMs = 11_001L
            )
        )
    }

    @Test
    fun computeTimerProgressPermille_clampsAndHandlesInvalidTotals() {
        assertEquals(0, computeTimerProgressPermille(0L, 10_000L))
        assertEquals(500, computeTimerProgressPermille(5_000L, 10_000L))
        assertEquals(1000, computeTimerProgressPermille(10_000L, 10_000L))
        assertEquals(1000, computeTimerProgressPermille(15_000L, 10_000L))
        assertEquals(0, computeTimerProgressPermille(-100L, 10_000L))
        assertEquals(0, computeTimerProgressPermille(5_000L, 0L))
        assertEquals(0, computeTimerProgressPermille(5_000L, -500L))
    }

    @Test
    fun computeResumeDayOffset_handlesSameDayMidnightMultiDayAndPast() {
        val la = TimeZone.getTimeZone("America/Los_Angeles")
        val sameMorning = epochMillis(la, 2026, Calendar.MAY, 10, 8, 0)
        val sameNight = epochMillis(la, 2026, Calendar.MAY, 10, 23, 59)
        assertEquals(0, computeResumeDayOffset(sameMorning, sameNight, la))

        val lateNight = epochMillis(la, 2026, Calendar.MAY, 10, 23, 30)
        val afterMidnight = epochMillis(la, 2026, Calendar.MAY, 11, 0, 15)
        assertEquals(1, computeResumeDayOffset(lateNight, afterMidnight, la))

        val threeDaysLater = epochMillis(la, 2026, Calendar.MAY, 13, 1, 0)
        assertEquals(3, computeResumeDayOffset(lateNight, threeDaysLater, la))

        // Past timestamps clamp cleanly to 0.
        assertEquals(0, computeResumeDayOffset(afterMidnight, lateNight, la))
    }

    @Test
    fun computeResumeDayOffset_handlesDstTransitionsInLosAngeles() {
        val la = TimeZone.getTimeZone("America/Los_Angeles")

        // Spring forward (2026-03-08): 01:30 PST to 00:30 PDT next day is < 24 real hours.
        val beforeSpringForward = epochMillis(la, 2026, Calendar.MARCH, 8, 1, 30)
        val dayAfterSpringForward = epochMillis(la, 2026, Calendar.MARCH, 9, 0, 30)
        assertEquals(1, computeResumeDayOffset(beforeSpringForward, dayAfterSpringForward, la))

        // Fall back (2026-11-01): 00:30 PDT to 00:30 PST next day is 25 real hours.
        val beforeFallBack = epochMillis(la, 2026, Calendar.NOVEMBER, 1, 0, 30)
        val dayAfterFallBack = epochMillis(la, 2026, Calendar.NOVEMBER, 2, 0, 30)
        assertEquals(1, computeResumeDayOffset(beforeFallBack, dayAfterFallBack, la))
    }

    @Test
    fun computeResumeDayOffset_handlesMaximumCustomDayInputInConstantTime() {
        val la = TimeZone.getTimeZone("America/Los_Angeles")
        val start = epochMillis(la, 2026, Calendar.MAY, 10, 12, 0)
        val end = start + (999_999L * 86_400_000L)
        assertEquals(999_999, computeResumeDayOffset(start, end, la))
    }

    @Test
    fun promptTimeout_defaultsAndConvertsToMillisOrNull() {
        assertEquals(10, DEFAULT_PROMPT_TIMEOUT_SECONDS)
        assertEquals(listOf(5, 10, 15, 30, 0), PROMPT_TIMEOUT_OPTIONS_SECONDS)
        assertEquals(5_000L, promptTimeoutMillis(5))
        assertEquals(10_000L, promptTimeoutMillis(10))
        assertEquals(30_000L, promptTimeoutMillis(30))
        assertEquals(null, promptTimeoutMillis(0))
        assertEquals(null, promptTimeoutMillis(-5))
    }

    private fun epochMillis(
        timeZone: TimeZone,
        year: Int,
        month: Int,
        dayOfMonth: Int,
        hourOfDay: Int,
        minute: Int
    ): Long = Calendar.getInstance(timeZone).apply {
        set(year, month, dayOfMonth, hourOfDay, minute, 0)
        set(Calendar.MILLISECOND, 0)
    }.timeInMillis
}
