package com.vibes.autosilenttimer

import android.annotation.SuppressLint
import android.content.Context
import android.content.SharedPreferences

/**
 * Typed wrapper around the app's single [SharedPreferences] file
 * ("auto_silent_timer").
 *
 * Implemented as a small class constructed with a [Context]: `Prefs(context)`.
 * The application context is used internally, so an instance is safe to hold,
 * and any number of instances created from different components (Activity,
 * Service, BroadcastReceiver) all read/write the same backing file and stay
 * consistent.
 */
class Prefs(context: Context) {

    private val prefs: SharedPreferences =
        context.applicationContext.getSharedPreferences(FILE_NAME, Context.MODE_PRIVATE)

    /**
     * Last unit the user picked in the custom-duration row, as one of
     * "minutes" / "hours" / "days". Defaults to "hours".
     */
    var lastUnit: String
        get() = prefs.getString(KEY_LAST_UNIT, DEFAULT_UNIT) ?: DEFAULT_UNIT
        set(value) = prefs.edit().putString(KEY_LAST_UNIT, value).apply()

    /**
     * Last accepted silent-mode timer duration, in milliseconds. A value of 0L
     * means the user has not accepted a duration yet.
     */
    var lastDurationMillis: Long
        get() = prefs.getLong(KEY_LAST_DURATION_MILLIS, 0L)
        set(value) = prefs.edit().putLong(KEY_LAST_DURATION_MILLIS, value.coerceAtLeast(0L)).apply()

    /**
     * Whether the user currently has monitoring enabled. Defaults to true: the
     * app represents the user's intent as "on", and auto-starts the engine once
     * the required permissions are present. An explicit Stop sets this to false.
     */
    var monitoringEnabled: Boolean
        get() = prefs.getBoolean(KEY_MONITORING_ENABLED, true)
        set(value) = prefs.edit().putBoolean(KEY_MONITORING_ENABLED, value).apply()

    /**
     * Suppresses prompts when the ringer switches to silent or vibrate while the
     * screen is off. Defaults to true so fresh installs and upgrades from earlier
     * versions both skip background/pocket-triggered routine changes out of the box.
     */
    var onlyPromptWhenScreenOn: Boolean
        get() = prefs.getBoolean(KEY_ONLY_PROMPT_WHEN_SCREEN_ON, true)
        set(value) = prefs.edit().putBoolean(KEY_ONLY_PROMPT_WHEN_SCREEN_ON, value).apply()

    /**
     * Suppresses prompts when a silence event lands right next to a Wi-Fi connect
     * or disconnect transition (a common signature of home/work automation routines).
     * Defaults to true for both fresh installs and upgrades.
     */
    var skipWifiRoutines: Boolean
        get() = prefs.getBoolean(KEY_SKIP_WIFI_ROUTINES, true)
        set(value) = prefs.edit().putBoolean(KEY_SKIP_WIFI_ROUTINES, value).apply()

    /**
     * Seconds before an untouched silent-mode prompt auto-dismisses as if the user
     * tapped Stay silent. Zero disables auto-dismiss. Defaults to 10 seconds for
     * both fresh installs and upgrades from earlier versions.
     */
    var promptTimeoutSeconds: Int
        get() = prefs.getInt(KEY_PROMPT_TIMEOUT_SECONDS, DEFAULT_PROMPT_TIMEOUT_SECONDS)
            .coerceAtLeast(0)
        set(value) = prefs.edit().putInt(KEY_PROMPT_TIMEOUT_SECONDS, value.coerceAtLeast(0)).apply()

    /**
     * Wall-clock time (epoch millis) when the user last answered Google Play's
     * flexible in-app update sheet, or 0L if never. Used to enforce a quiet period
     * between ordinary update prompts without muting high-priority releases.
     */
    var lastUpdatePromptAtMillis: Long
        get() = prefs.getLong(KEY_LAST_UPDATE_PROMPT_AT, 0L).coerceAtLeast(0L)
        set(value) = prefs.edit().putLong(KEY_LAST_UPDATE_PROMPT_AT, value.coerceAtLeast(0L)).apply()

    /**
     * Wall-clock time (epoch millis, [System.currentTimeMillis] basis) at which
     * the ringer should be restored to normal, or 0L when no timer is active.
     */
    var timerEndAtMillis: Long
        get() = prefs.getLong(KEY_TIMER_END_AT, 0L)
        set(value) = prefs.edit().putLong(KEY_TIMER_END_AT, value).apply()

    /**
     * Total duration (in millis) originally chosen for the active timer, or 0L
     * when no timer is active. Used to compute countdown progress independently of
     * [lastDurationMillis], which remembers the previous choice even after clearing.
     */
    var timerDurationMillis: Long
        get() = prefs.getLong(KEY_TIMER_DURATION_MILLIS, 0L)
        set(value) = prefs.edit().putLong(KEY_TIMER_DURATION_MILLIS, value.coerceAtLeast(0L)).apply()

    /** Clears any active timer by resetting [timerEndAtMillis] and [timerDurationMillis] to 0L. */
    fun clearTimer() {
        timerEndAtMillis = 0L
        timerDurationMillis = 0L
    }

    // region Process-death bookkeeping (see ProcessDeath)

    /**
     * True from [MonitorService.onCreate] until [MonitorService.onDestroy]. If it
     * is still true when the service is created again, the previous process died
     * without a clean shutdown: Android, the phone maker, or the user killed it.
     *
     * Written synchronously ([SharedPreferences.Editor.commit]) because a kill can
     * follow at any moment and an unflushed write would hide it.
     */
    var serviceAlive: Boolean
        get() = prefs.getBoolean(KEY_SERVICE_ALIVE, false)
        @SuppressLint("ApplySharedPref") // Deliberate: must hit disk before a kill can.
        set(value) {
            prefs.edit().putBoolean(KEY_SERVICE_ALIVE, value).commit()
        }

    /** Wall-clock time (epoch millis) the service last started, or 0L. Committed synchronously. */
    var lastServiceStartAt: Long
        get() = prefs.getLong(KEY_LAST_SERVICE_START_AT, 0L)
        @SuppressLint("ApplySharedPref") // Deliberate: see serviceAlive.
        set(value) {
            prefs.edit().putLong(KEY_LAST_SERVICE_START_AT, value).commit()
        }

    /** Coarse cause of the last detected kill, as a [KillCause] name, or null if none. */
    val lastKillCause: String?
        get() = prefs.getString(KEY_LAST_KILL_CAUSE, null)

    /** Android's own free-text description of the last kill, when it gave one. */
    val lastKillDescription: String?
        get() = prefs.getString(KEY_LAST_KILL_DESCRIPTION, null)

    /** Wall-clock time (epoch millis) of the last detected kill, or 0L. */
    val lastKillAt: Long
        get() = prefs.getLong(KEY_LAST_KILL_AT, 0L)

    /**
     * Timestamp ([lastKillAt]) of the kill notice the user explicitly dismissed,
     * or 0L. Keying dismissal to a specific timestamp hides only that notice while
     * letting any future kill recorded via [recordKill] surface again.
     */
    var dismissedKillAt: Long
        get() = prefs.getLong(KEY_DISMISSED_KILL_AT, 0L)
        set(value) = prefs.edit().putLong(KEY_DISMISSED_KILL_AT, value).apply()

    /** Records a detected kill so the UI can show why monitoring stopped. */
    fun recordKill(cause: KillCause, description: String?, atMillis: Long) {
        prefs.edit()
            .putString(KEY_LAST_KILL_CAUSE, cause.name)
            .putString(KEY_LAST_KILL_DESCRIPTION, description)
            .putLong(KEY_LAST_KILL_AT, atMillis)
            .apply()
    }

    // endregion

    companion object {
        const val FILE_NAME = "auto_silent_timer"
        const val DEFAULT_UNIT = "hours"

        private const val KEY_LAST_UNIT = "last_unit"
        private const val KEY_LAST_DURATION_MILLIS = "last_duration_millis"
        private const val KEY_MONITORING_ENABLED = "monitoring_enabled"
        private const val KEY_ONLY_PROMPT_WHEN_SCREEN_ON = "only_prompt_when_screen_on"
        private const val KEY_SKIP_WIFI_ROUTINES = "skip_wifi_routines"
        private const val KEY_PROMPT_TIMEOUT_SECONDS = "prompt_timeout_seconds"
        private const val KEY_LAST_UPDATE_PROMPT_AT = "last_update_prompt_at_millis"
        private const val KEY_TIMER_END_AT = "timer_end_at_millis"
        private const val KEY_TIMER_DURATION_MILLIS = "timer_duration_millis"
        private const val KEY_SERVICE_ALIVE = "service_alive"
        private const val KEY_LAST_SERVICE_START_AT = "last_service_start_at"
        private const val KEY_LAST_KILL_CAUSE = "last_kill_cause"
        private const val KEY_LAST_KILL_DESCRIPTION = "last_kill_description"
        private const val KEY_LAST_KILL_AT = "last_kill_at"
        private const val KEY_DISMISSED_KILL_AT = "dismissed_kill_at"
    }
}
