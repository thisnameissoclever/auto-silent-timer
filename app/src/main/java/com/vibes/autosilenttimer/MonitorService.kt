package com.vibes.autosilenttimer

import android.app.NotificationManager
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.media.AudioManager
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import androidx.annotation.RequiresApi
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

/**
 * Always-on foreground service that watches the ringer mode and drives the
 * silent-mode prompt.
 *
 * Responsibilities:
 *  - Run as a `specialUse` foreground service with the ongoing notification.
 *  - Runtime-register a receiver for [AudioManager.RINGER_MODE_CHANGED_ACTION].
 *  - On a *user-initiated* switch to VIBRATE/SILENT, show the overlay prompt.
 *  - On a *user-initiated* return to NORMAL, cancel any pending restore alarm
 *    and clear the timer.
 *
 * Monitoring on/off is owned by the UI ([Prefs.monitoringEnabled] + the
 * companion [start]/[stop]); this service never modifies that flag. Self-made
 * ringer changes are filtered out via [RingerController.shouldIgnore].
 *
 * Staying alive: the ringer broadcast is only delivered to a running process, so
 * this service is the app. Android (or the phone maker, or the user) can kill it
 * at any time; nothing in-process can prevent that. What the app does instead:
 *  - reports each kill ([ProcessDeath]) so the main screen tells the truth,
 *  - restarts on every hook it has: sticky restart, boot, app update
 *    ([BootReceiver]), the timer alarm ([TimerActionReceiver]) and the app
 *    being opened ([MainActivity]),
 *  - asks for the battery-optimization exemption, the one setting that makes
 *    kills rare ([Permissions.hasUnrestrictedBattery]).
 */
class MonitorService : Service() {

    private var overlay: OverlayController? = null
    private var ringerReceiver: BroadcastReceiver? = null
    private var dndReceiver: BroadcastReceiver? = null
    private var connectivityManager: ConnectivityManager? = null
    private var wifiCallback: ConnectivityManager.NetworkCallback? = null

    // Main-thread-only Wi-Fi state used to ignore the initial callback for a
    // network that was already connected when the service started.
    private var initialWifiNetwork: Network? = null
    private var seenInitialWifi: Boolean = false
    private val activeWifiNetworks = mutableSetOf<Network>()
    private var lastSilenceEventAt: Long = 0L

    private val handler = Handler(Looper.getMainLooper())

    // Touched only on the main thread: both broadcast receivers are dispatched
    // there (registered without a handler) and [handler] targets the main looper,
    // so the deferred-prompt state needs no synchronization.
    private var pendingPrompt: Runnable? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        // First: if the previous process was killed, record why before anything
        // else can fail. Also marks this instance alive.
        ProcessDeath.noteServiceStart(this)
        NotificationHelper.ensureChannels(this)

        overlay = OverlayController(
            context = this,
            onOk = { durationMillis -> onOverlayOk(durationMillis) },
            onCancel = { onOverlayCancel() }
        )

        val receiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context, intent: Intent?) {
                if (intent?.action == AudioManager.RINGER_MODE_CHANGED_ACTION) {
                    onRingerModeChanged()
                }
            }
        }
        ringerReceiver = receiver
        ContextCompat.registerReceiver(
            this,
            receiver,
            IntentFilter(AudioManager.RINGER_MODE_CHANGED_ACTION),
            ContextCompat.RECEIVER_NOT_EXPORTED
        )

        // Track DND/Bedtime transitions so a ringer change they cause can be told
        // apart from the user flipping the ringer switch. System broadcast: still
        // delivered to a NOT_EXPORTED runtime receiver.
        val dnd = object : BroadcastReceiver() {
            override fun onReceive(context: Context, intent: Intent?) {
                if (intent?.action == NotificationManager.ACTION_INTERRUPTION_FILTER_CHANGED) {
                    RingerController.noteDndFilterChanged()
                    onDndFilterChanged()
                }
            }
        }
        dndReceiver = dnd
        ContextCompat.registerReceiver(
            this,
            dnd,
            IntentFilter(NotificationManager.ACTION_INTERRUPTION_FILTER_CHANGED),
            ContextCompat.RECEIVER_NOT_EXPORTED
        )

        registerWifiCallback()
        isRunning = true
    }

    /**
     * Subscribes to Wi-Fi availability transitions for routine correlation.
     *
     * ConnectivityManager immediately replays `onAvailable` for an already
     * connected Wi-Fi network, which would otherwise look like a fresh arrival
     * right at service startup. Snapshot the active network only if it carries
     * [NetworkCapabilities.TRANSPORT_WIFI]; when there is no active Wi-Fi at
     * startup, mark the seed already consumed so the next connect counts as real.
     * All mutations hop onto [handler] and guard against a stale callback after
     * [onDestroy].
     */
    private fun registerWifiCallback() {
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
        connectivityManager = cm

        val active = try {
            cm.activeNetwork
        } catch (e: SecurityException) {
            null
        } catch (e: RuntimeException) {
            null
        }
        val activeCaps = if (active != null) {
            try {
                cm.getNetworkCapabilities(active)
            } catch (e: SecurityException) {
                null
            } catch (e: RuntimeException) {
                null
            }
        } else {
            null
        }
        if (active != null && activeCaps?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true) {
            initialWifiNetwork = active
            seenInitialWifi = false
        } else {
            initialWifiNetwork = null
            seenInitialWifi = true
        }

        val request = NetworkRequest.Builder()
            .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
            .build()
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                val atMs = SystemClock.elapsedRealtime()
                val cb = this
                handler.post {
                    if (wifiCallback !== cb) return@post
                    if (!seenInitialWifi) {
                        seenInitialWifi = true
                        if (network == initialWifiNetwork) {
                            activeWifiNetworks.add(network)
                            return@post
                        }
                    }
                    if (!activeWifiNetworks.add(network)) return@post
                    RingerController.noteWifiTransition(atMs)
                    onWifiTransition(atMs)
                }
            }

            override fun onLost(network: Network) {
                val atMs = SystemClock.elapsedRealtime()
                val cb = this
                handler.post {
                    if (wifiCallback !== cb) return@post
                    val removed = activeWifiNetworks.remove(network)
                    val lostInitialBeforeAvailable = if (!seenInitialWifi && network == initialWifiNetwork) {
                        seenInitialWifi = true
                        true
                    } else {
                        false
                    }
                    if (removed || lostInitialBeforeAvailable) {
                        RingerController.noteWifiTransition(atMs)
                        onWifiTransition(atMs)
                    }
                }
            }
        }
        try {
            cm.registerNetworkCallback(request, callback)
            wifiCallback = callback
        } catch (e: SecurityException) {
            // Some OEM policies restrict network callbacks; keep monitoring without Wi-Fi hints.
            wifiCallback = null
            connectivityManager = null
        } catch (e: RuntimeException) {
            // Defend against OEM-specific callback limits (e.g. TooManyRequestsException).
            wifiCallback = null
            connectivityManager = null
        }
    }

    private fun unregisterWifiCallback() {
        val cm = connectivityManager
        val callback = wifiCallback
        wifiCallback = null
        connectivityManager = null
        initialWifiNetwork = null
        seenInitialWifi = false
        activeWifiNetworks.clear()
        if (cm != null && callback != null) {
            try {
                cm.unregisterNetworkCallback(callback)
            } catch (e: IllegalArgumentException) {
                // Callback was not registered; ignore.
            } catch (e: RuntimeException) {
                // Avoid crashing teardown on OEM connectivity-service quirks.
            }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // intent may be null on sticky redelivery; nothing here depends on it.
        val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
        } else {
            0
        }
        val promoted = try {
            ServiceCompat.startForeground(
                this,
                NotificationHelper.FGS_ID,
                NotificationHelper.buildMonitorNotification(this),
                type
            )
            true
        } catch (e: IllegalStateException) {
            // Android 12+ refuses a foreground start from the background when the
            // app has no exemption (for example a sticky restart while the app is
            // battery-restricted). The compat helper lets that propagate, and an
            // uncaught exception here would crash the process; a few crashes in
            // a row and Android stops restarting the service at all. Stop cleanly
            // instead: the next app open, boot, update or timer expiry starts it.
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && Api31.isStartNotAllowed(e)) {
                false
            } else {
                throw e
            }
        }
        if (!promoted) {
            ProcessDeath.noteRestartRefused(this)
            stopSelf()
            return START_NOT_STICKY
        }
        rearmPendingTimer()
        return START_STICKY
    }

    /**
     * Re-arms the restore alarm for a timer still pending in [Prefs].
     *
     * `AlarmManager` alarms do not survive a reboot, but [Prefs.timerEndAtMillis]
     * does - so without this a timer active before a reboot would be silently
     * lost and the ringer never restored. Re-scheduling on every (re)start of the
     * service covers boot, sticky redelivery and auto-start; it is idempotent
     * because [AlarmScheduler.schedule] replaces any identical pending alarm. An
     * already-elapsed end time fires the alarm (near-)immediately, the desired
     * catch-up when the timer ran out while the device was off.
     */
    private fun rearmPendingTimer() {
        val end = Prefs(this).timerEndAtMillis
        if (end > 0L) {
            AlarmScheduler.schedule(this, end)
        }
    }

    private fun onRingerModeChanged() {
        if (RingerController.shouldIgnore()) return
        when (RingerController.currentMode(this)) {
            AudioManager.RINGER_MODE_VIBRATE,
            AudioManager.RINGER_MODE_SILENT -> {
                val now = SystemClock.elapsedRealtime()
                val screenOn = isScreenInteractive()
                if (Prefs(this).onlyPromptWhenScreenOn && !screenOn) {
                    lastSilenceEventAt = 0L
                    cancelPendingPrompt()
                    return
                }
                lastSilenceEventAt = now
                scheduleSilencePrompt(now, screenOn)
            }

            AudioManager.RINGER_MODE_NORMAL -> {
                // User manually returned to normal: drop any pending timer/overlay.
                lastSilenceEventAt = 0L
                cancelPendingPrompt()
                AlarmScheduler.cancel(this)
                Prefs(this).clearTimer()
                NotificationHelper.updateMonitorNotification(this)
                overlay?.let { if (it.isShowing) it.dismiss() }
            }
        }
    }

    private fun isScreenInteractive(): Boolean {
        val powerManager = getSystemService(Context.POWER_SERVICE) as PowerManager
        return powerManager.isInteractive
    }

    /**
     * Shows the silent-mode prompt unless the silence was caused by a screen-off
     * event, Do Not Disturb or Bedtime mode, or a nearby Wi-Fi transition.
     *
     * `RINGER_MODE_CHANGED`, `ACTION_INTERRUPTION_FILTER_CHANGED`, and Wi-Fi
     * callbacks are delivered from independent paths with no guaranteed ordering,
     * so the prompt is deferred briefly to let companion events land.
     */
    private fun scheduleSilencePrompt(eventAt: Long, screenOnAtChange: Boolean) {
        cancelPendingPrompt()
        val runnable = Runnable {
            pendingPrompt = null
            val prefs = Prefs(this)
            val reason = evaluatePromptSuppression(
                onlyWhenScreenOn = prefs.onlyPromptWhenScreenOn,
                screenInteractiveAtChange = screenOnAtChange,
                dndChangedRecently = RingerController.dndChangedRecently(),
                dndActive = RingerController.isDndActive(this),
                skipWifiRoutines = prefs.skipWifiRoutines,
                ringerChangedAtMs = eventAt,
                lastWifiTransitionAtMs = RingerController.lastWifiTransitionMillis()
            )
            if (reason != PromptSuppressionReason.NONE) return@Runnable
            // The user may have flipped back to normal during the delay.
            if (RingerController.currentMode(this) == AudioManager.RINGER_MODE_NORMAL) return@Runnable
            // User silenced the phone: prompt (replacing-the-timer happens on OK).
            overlay?.let { if (!it.isShowing) it.show() }
        }
        pendingPrompt = runnable
        handler.postDelayed(runnable, PROMPT_DELAY_MS)
    }

    private fun cancelPendingPrompt() {
        pendingPrompt?.let { handler.removeCallbacks(it) }
        pendingPrompt = null
    }

    /**
     * Retracts a pending or still-undecided prompt when a Wi-Fi connect or
     * disconnect arrives within [WIFI_CORRELATION_WINDOW_MS] of the silence event.
     * Once the user commits a timer, Wi-Fi transitions never cancel it.
     */
    private fun onWifiTransition(atMs: Long) {
        val prefs = Prefs(this)
        if (!shouldRetractPromptForWifi(
                skipWifiRoutines = prefs.skipWifiRoutines,
                hasCommittedTimer = prefs.timerEndAtMillis > 0L,
                lastSilenceAtMs = lastSilenceEventAt,
                wifiTransitionAtMs = atMs
            )
        ) {
            return
        }
        cancelPendingPrompt()
        overlay?.let { if (it.isShowing) it.dismiss() }
    }

    /**
     * Reacts to a DND/Bedtime interruption-filter change.
     *
     * [scheduleSilencePrompt] only waits [PROMPT_DELAY_MS] for this broadcast, but
     * the two broadcasts have no guaranteed ordering and the filter change can land
     * later than that - by which point the prompt may already be showing for what
     * is really a DND-driven silence. So if DND is now active and the user has not
     * yet committed a timer, retract the still-undecided prompt (and drop any prompt
     * still pending). Runs on the main thread, so touching the overlay is safe.
     */
    private fun onDndFilterChanged() {
        if (!RingerController.isDndActive(this)) return
        if (Prefs(this).timerEndAtMillis > 0L) return
        cancelPendingPrompt()
        overlay?.let { if (it.isShowing) it.dismiss() }
    }

    private fun onOverlayOk(durationMillis: Long) {
        val prefs = Prefs(this)
        val end = System.currentTimeMillis() + durationMillis
        prefs.timerEndAtMillis = end
        prefs.timerDurationMillis = durationMillis
        AlarmScheduler.schedule(this, end)
        NotificationHelper.updateMonitorNotification(this)
        overlay?.dismiss()
    }

    private fun onOverlayCancel() {
        // Stay silenced indefinitely: just dismiss, no timer.
        overlay?.dismiss()
    }

    override fun onDestroy() {
        cancelPendingPrompt()
        unregisterWifiCallback()
        listOfNotNull(ringerReceiver, dndReceiver).forEach {
            try {
                unregisterReceiver(it)
            } catch (e: IllegalArgumentException) {
                // Receiver was not registered; ignore.
            }
        }
        ringerReceiver = null
        dndReceiver = null
        overlay?.dismiss()
        overlay = null
        isRunning = false
        // A clean shutdown (Stop button, stopSelf) is not a kill.
        ProcessDeath.noteServiceStop(this)
        super.onDestroy()
    }

    // Kept in its own class so devices below API 31 never load the exception class.
    @RequiresApi(Build.VERSION_CODES.S)
    private object Api31 {
        fun isStartNotAllowed(e: Throwable): Boolean =
            e is android.app.ForegroundServiceStartNotAllowedException
    }

    companion object {
        /**
         * How long the silent-mode prompt is deferred so a DND/Bedtime-driven
         * silence (whose `ACTION_INTERRUPTION_FILTER_CHANGED` broadcast may arrive
         * after this ringer change) can be recognised before the prompt appears.
         *
         * Kept comfortably under [RingerController.DND_CORRELATION_WINDOW_MS] and
         * well below the threshold of a perceptible UI lag: it widens the margin
         * for the two unordered broadcasts to be correlated at the cost of the
         * prompt appearing a fraction of a second later after a genuine silence.
         */
        private const val PROMPT_DELAY_MS = 500L

        /**
         * True while a [MonitorService] instance exists in this process.
         *
         * Exact by construction: the activity, the receivers and the service all
         * share one process, so if that process was killed the flag died with it
         * and a fresh process starts out false. This is what "monitoring is on"
         * should mean, as opposed to "the user wants it on".
         */
        @Volatile
        var isRunning: Boolean = false
            private set

        /**
         * Starts the monitoring service in the foreground.
         *
         * On Android 12+ the call itself is refused, with an exception, when the
         * app is in the background without an exemption (for example an inexact
         * timer alarm on a phone that denied exact alarms). Catch it: crashing a
         * receiver helps nobody, and the next app open starts the service anyway.
         *
         * @return false if Android refused; the refusal is recorded for the UI.
         */
        fun start(context: Context): Boolean {
            return try {
                ContextCompat.startForegroundService(
                    context,
                    Intent(context, MonitorService::class.java)
                )
                true
            } catch (e: IllegalStateException) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && Api31.isStartNotAllowed(e)) {
                    ProcessDeath.noteRestartRefused(context)
                    false
                } else {
                    throw e
                }
            }
        }

        /**
         * Starts monitoring if the user wants it on ([Prefs.monitoringEnabled]) and
         * both required permissions are present. Starting an already-running
         * service is a no-op, so every restart hook can call this freely.
         *
         * @return true if the service was started (or was already running).
         */
        fun startIfEnabled(context: Context): Boolean {
            val wanted = Prefs(context).monitoringEnabled &&
                Permissions.canDrawOverlays(context) &&
                Permissions.hasDndAccess(context)
            return wanted && start(context)
        }

        /** Stops the monitoring service. */
        fun stop(context: Context) {
            context.stopService(Intent(context, MonitorService::class.java))
        }
    }
}
