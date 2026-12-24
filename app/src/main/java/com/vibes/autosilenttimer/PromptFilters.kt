package com.vibes.autosilenttimer

import java.time.Instant
import java.time.ZoneId
import java.time.temporal.ChronoUnit
import java.util.TimeZone
import kotlin.math.abs

/**
 * Symmetric correlation window (in milliseconds) linking a ringer change to a
 * nearby Wi-Fi connect or disconnect transition.
 *
 * Arrival and departure automations (Modes and Routines, Tasker, or Rule engines)
 * fire the ringer change and network callback on independent system paths with no
 * guaranteed ordering. One second is wide enough to catch both orders without
 * swallowing a later manual flip after walking into a building.
 */
internal const val WIFI_CORRELATION_WINDOW_MS = 1000L

/** Default prompt auto-dismiss delay in seconds for fresh installs and upgrades. */
internal const val DEFAULT_PROMPT_TIMEOUT_SECONDS = 10

/** Selectable auto-dismiss durations in seconds (`0` disables auto-dismiss). */
internal val PROMPT_TIMEOUT_OPTIONS_SECONDS = listOf(5, 10, 15, 30, 0)

/**
 * Converts a configured auto-dismiss timeout in seconds into milliseconds,
 * or returns `null` when auto-dismiss is disabled (`<= 0`).
 */
internal fun promptTimeoutMillis(timeoutSeconds: Int): Long? {
    if (timeoutSeconds <= 0) return null
    return timeoutSeconds.toLong() * 1_000L
}

/** Reason the prompt was suppressed, or [NONE] when the overlay should appear. */
internal enum class PromptSuppressionReason {
    NONE,
    SCREEN_OFF,
    DND_ACTIVE,
    WIFI_TRANSITION
}

/**
 * True when both monotonic timestamps are populated (non-zero) and separated by
 * at most [windowMs]. A negative [windowMs] disables matching cleanly.
 */
internal fun isWithinCorrelationWindow(
    eventAtMs: Long,
    transitionAtMs: Long,
    windowMs: Long
): Boolean {
    if (windowMs < 0L || eventAtMs == 0L || transitionAtMs == 0L) return false
    return abs(eventAtMs - transitionAtMs) <= windowMs
}

/**
 * Decides whether a silence event should suppress the overlay prompt.
 *
 * Checks run in priority order: screen-off first (cheapest and avoids delayed work
 * when the user never even woke the phone), DND next (requires both a recent
 * transition and an active filter so manual silences under an always-on DND
 * schedule still prompt), and finally Wi-Fi transition correlation.
 */
internal fun evaluatePromptSuppression(
    onlyWhenScreenOn: Boolean,
    screenInteractiveAtChange: Boolean,
    dndChangedRecently: Boolean,
    dndActive: Boolean,
    skipWifiRoutines: Boolean,
    ringerChangedAtMs: Long,
    lastWifiTransitionAtMs: Long,
    wifiWindowMs: Long = WIFI_CORRELATION_WINDOW_MS
): PromptSuppressionReason {
    if (onlyWhenScreenOn && !screenInteractiveAtChange) {
        return PromptSuppressionReason.SCREEN_OFF
    }
    if (dndChangedRecently && dndActive) {
        return PromptSuppressionReason.DND_ACTIVE
    }
    if (skipWifiRoutines &&
        isWithinCorrelationWindow(ringerChangedAtMs, lastWifiTransitionAtMs, wifiWindowMs)
    ) {
        return PromptSuppressionReason.WIFI_TRANSITION
    }
    return PromptSuppressionReason.NONE
}

/**
 * True when a late-arriving Wi-Fi transition should retract a pending or still
 * undecided prompt. Once the user commits a timer, Wi-Fi flaps never undo it.
 */
internal fun shouldRetractPromptForWifi(
    skipWifiRoutines: Boolean,
    hasCommittedTimer: Boolean,
    lastSilenceAtMs: Long,
    wifiTransitionAtMs: Long,
    wifiWindowMs: Long = WIFI_CORRELATION_WINDOW_MS
): Boolean {
    return skipWifiRoutines &&
        !hasCommittedTimer &&
        isWithinCorrelationWindow(lastSilenceAtMs, wifiTransitionAtMs, wifiWindowMs)
}

/**
 * Returns remaining countdown progress in permille (`0..1000`), clamped at both
 * bounds so callers can feed the value straight into a progress indicator.
 */
internal fun computeTimerProgressPermille(remainingMs: Long, totalDurationMs: Long): Int {
    if (totalDurationMs <= 0L || remainingMs <= 0L) return 0
    if (remainingMs >= totalDurationMs) return 1000
    return ((remainingMs.toDouble() / totalDurationMs.toDouble()) * 1000.0)
        .toInt()
        .coerceIn(0, 1000)
}

/**
 * Calendar-day difference between [nowMillis] and [resumeMillis] in [timeZone]:
 * `0` means the same local day, `1` means tomorrow, and `2+` means N days ahead.
 * Past resume times clamp to `0`.
 *
 * Uses O(1) [LocalDate] arithmetic via [ChronoUnit.DAYS.between] (available on
 * API 26+) so DST shifts and large 6-digit day inputs never drift or stall the UI.
 */
internal fun computeResumeDayOffset(
    nowMillis: Long,
    resumeMillis: Long,
    timeZone: TimeZone = TimeZone.getDefault()
): Int {
    val zone: ZoneId = timeZone.toZoneId()
    val startDate = Instant.ofEpochMilli(nowMillis).atZone(zone).toLocalDate()
    val resumeDate = Instant.ofEpochMilli(resumeMillis).atZone(zone).toLocalDate()
    val days = ChronoUnit.DAYS.between(startDate, resumeDate)
    if (days <= 0L) return 0
    return days.coerceAtMost(Int.MAX_VALUE.toLong()).toInt()
}
