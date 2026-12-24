package com.vibes.autosilenttimer

import android.app.Activity
import android.util.Log
import androidx.activity.ComponentActivity
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.IntentSenderRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.lifecycle.Lifecycle
import com.google.android.play.core.appupdate.AppUpdateManager
import com.google.android.play.core.appupdate.AppUpdateManagerFactory
import com.google.android.play.core.appupdate.AppUpdateOptions
import com.google.android.play.core.install.InstallStateUpdatedListener
import com.google.android.play.core.install.model.AppUpdateType
import com.google.android.play.core.install.model.InstallStatus as PlayInstallStatus
import com.google.android.play.core.install.model.UpdateAvailability
import com.vibes.autosilenttimer.PlayAppUpdateDecision.Action
import com.vibes.autosilenttimer.PlayAppUpdateDecision.Availability
import com.vibes.autosilenttimer.PlayAppUpdateDecision.InstallStatus

/**
 * Integrates Google Play's flexible in-app updates with [MainActivity].
 *
 * Uses Play's own system sheet when a newer build is available, downloads in the
 * background without interrupting ringer monitoring, and notifies the activity
 * once the download completes so the user can choose when to restart. Every Play
 * error (including sideloaded installs with no Play ownership) is logged quietly
 * and never crashes or shows an error dialog.
 */
class PlayAppUpdateController(
    private val activity: ComponentActivity,
    private val prefs: Prefs,
    private val onUpdateDownloaded: () -> Unit,
    private val onUpdateNotReady: () -> Unit
) {
    private val appUpdateManager: AppUpdateManager =
        AppUpdateManagerFactory.create(activity.applicationContext)

    private var listenerRegistered = false
    private var checkInFlight = false
    private var flowInFlight = false

    private val updateLauncher: ActivityResultLauncher<IntentSenderRequest> =
        activity.registerForActivityResult(ActivityResultContracts.StartIntentSenderForResult()) { result ->
            flowInFlight = false
            // Record the prompt timestamp only once the user actually answered the
            // sheet so a failed launch never silences the next foreground check.
            if (result.resultCode == Activity.RESULT_OK ||
                result.resultCode == Activity.RESULT_CANCELED
            ) {
                prefs.lastUpdatePromptAtMillis = System.currentTimeMillis()
            }
        }

    private val installStateListener = InstallStateUpdatedListener { state ->
        when (mapInstallStatus(state.installStatus())) {
            InstallStatus.DOWNLOADED -> onUpdateDownloaded()
            InstallStatus.INSTALLED,
            InstallStatus.FAILED,
            InstallStatus.CANCELED -> onUpdateNotReady()
            else -> Unit
        }
    }

    fun onStart() {
        if (listenerRegistered) return
        appUpdateManager.registerListener(installStateListener)
        listenerRegistered = true
    }

    fun onStop() {
        if (!listenerRegistered) return
        appUpdateManager.unregisterListener(installStateListener)
        listenerRegistered = false
    }

    fun checkForUpdate() {
        if (checkInFlight || flowInFlight) return
        checkInFlight = true
        appUpdateManager.appUpdateInfo
            .addOnSuccessListener { info ->
                checkInFlight = false
                val inputs = PlayAppUpdateDecision.Inputs(
                    availability = mapAvailability(info.updateAvailability()),
                    installStatus = mapInstallStatus(info.installStatus()),
                    flexibleAllowed = info.isUpdateTypeAllowed(AppUpdateType.FLEXIBLE),
                    priority = info.updatePriority(),
                    lastPromptAtMillis = prefs.lastUpdatePromptAtMillis.takeIf { it > 0L },
                    nowMillis = System.currentTimeMillis()
                )
                val decision = PlayAppUpdateDecision.decide(inputs)
                Log.i(
                    TAG,
                    "Play update check: availability=${inputs.availability} " +
                        "status=${inputs.installStatus} priority=${inputs.priority} " +
                        "action=${decision.action} reason=${decision.reason}"
                )
                when (decision.action) {
                    Action.SHOW_INSTALL_READY -> onUpdateDownloaded()
                    Action.START_FLEXIBLE -> {
                        if (activity.isFinishing ||
                            activity.isDestroyed ||
                            !activity.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)
                        ) {
                            return@addOnSuccessListener
                        }
                        flowInFlight = true
                        val started = try {
                            appUpdateManager.startUpdateFlowForResult(
                                info,
                                updateLauncher,
                                AppUpdateOptions.defaultOptions(AppUpdateType.FLEXIBLE)
                            )
                        } catch (e: RuntimeException) {
                            Log.w(TAG, "Unexpected error launching Play update flow", e)
                            false
                        }
                        if (!started) {
                            flowInFlight = false
                        }
                    }
                    Action.NONE -> Unit
                }
            }
            .addOnFailureListener { error ->
                checkInFlight = false
                Log.i(TAG, "Play update check unavailable: ${error.message}")
            }
            .addOnCanceledListener {
                checkInFlight = false
            }
    }

    /** Completes a downloaded flexible update; Google Play restarts the app to install it. */
    fun completeUpdate() {
        appUpdateManager.completeUpdate()
            .addOnFailureListener { error ->
                Log.w(TAG, "Failed to complete Play update", error)
                onUpdateNotReady()
            }
    }

    companion object {
        private const val TAG = "PlayAppUpdate"

        internal fun mapAvailability(value: Int): Availability = when (value) {
            UpdateAvailability.UPDATE_AVAILABLE -> Availability.AVAILABLE
            UpdateAvailability.UPDATE_NOT_AVAILABLE -> Availability.NOT_AVAILABLE
            UpdateAvailability.DEVELOPER_TRIGGERED_UPDATE_IN_PROGRESS ->
                Availability.DEVELOPER_TRIGGERED_IN_PROGRESS
            else -> Availability.UNKNOWN
        }

        internal fun mapInstallStatus(value: Int): InstallStatus = when (value) {
            PlayInstallStatus.PENDING -> InstallStatus.PENDING
            PlayInstallStatus.DOWNLOADING -> InstallStatus.DOWNLOADING
            PlayInstallStatus.DOWNLOADED -> InstallStatus.DOWNLOADED
            PlayInstallStatus.INSTALLING -> InstallStatus.INSTALLING
            PlayInstallStatus.INSTALLED -> InstallStatus.INSTALLED
            PlayInstallStatus.FAILED -> InstallStatus.FAILED
            PlayInstallStatus.CANCELED -> InstallStatus.CANCELED
            // Play reports UNKNOWN (0) when no update install is active.
            PlayInstallStatus.UNKNOWN -> InstallStatus.NONE
            else -> InstallStatus.UNKNOWN
        }
    }
}
