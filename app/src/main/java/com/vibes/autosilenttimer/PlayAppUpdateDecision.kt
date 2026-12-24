package com.vibes.autosilenttimer

/**
 * Pure decision logic for Google Play's flexible in-app update prompt.
 *
 * Kept free of Android framework imports so every branch is testable on the JVM,
 * because Google Play only returns real update metadata on devices installed from
 * Play whose account can see a newer version on its track.
 */
object PlayAppUpdateDecision {

    enum class Availability {
        UNKNOWN,
        NOT_AVAILABLE,
        AVAILABLE,
        DEVELOPER_TRIGGERED_IN_PROGRESS
    }

    enum class InstallStatus {
        NONE,
        PENDING,
        DOWNLOADING,
        DOWNLOADED,
        INSTALLING,
        INSTALLED,
        FAILED,
        CANCELED,
        REQUIRES_UI_INTENT,
        UNKNOWN
    }

    enum class Action {
        NONE,
        START_FLEXIBLE,
        SHOW_INSTALL_READY
    }

    data class Inputs(
        val availability: Availability,
        val installStatus: InstallStatus,
        val flexibleAllowed: Boolean,
        val priority: Int,
        /** Epoch millis when the user last answered Play's flexible prompt, or null if never. */
        val lastPromptAtMillis: Long?,
        val nowMillis: Long
    )

    data class Policy(
        val repromptIntervalMs: Long = DEFAULT_REPROMPT_INTERVAL_MS,
        val highPriority: Int = DEFAULT_HIGH_PRIORITY
    )

    data class Decision(
        val action: Action,
        val reason: String
    )

    const val DEFAULT_REPROMPT_INTERVAL_MS: Long = 24L * 60L * 60L * 1_000L
    const val DEFAULT_HIGH_PRIORITY: Int = 4

    private val DOWNLOAD_UNDERWAY = setOf(
        InstallStatus.PENDING,
        InstallStatus.DOWNLOADING,
        InstallStatus.INSTALLING
    )

    /**
     * Evaluates whether to prompt for a flexible update, offer a restart for an
     * already downloaded update, or stay quiet for now.
     */
    fun decide(inputs: Inputs, policy: Policy = Policy()): Decision {
        if (inputs.installStatus == InstallStatus.DOWNLOADED) {
            return Decision(Action.SHOW_INSTALL_READY, "flexible_downloaded")
        }
        if (inputs.availability == Availability.DEVELOPER_TRIGGERED_IN_PROGRESS) {
            return Decision(Action.NONE, "update_in_progress")
        }
        if (inputs.installStatus in DOWNLOAD_UNDERWAY) {
            return Decision(Action.NONE, "download_in_progress")
        }
        when (inputs.availability) {
            Availability.UNKNOWN -> return Decision(Action.NONE, "availability_unknown")
            Availability.NOT_AVAILABLE -> return Decision(Action.NONE, "not_available")
            else -> Unit
        }
        if (!inputs.flexibleAllowed) {
            return Decision(Action.NONE, "flexible_not_allowed")
        }

        val urgent = inputs.priority.coerceIn(0, 5) >= policy.highPriority
        if (!urgent && promptedRecently(inputs, policy)) {
            return Decision(Action.NONE, "recently_prompted")
        }

        return Decision(
            Action.START_FLEXIBLE,
            if (urgent) "high_priority" else "update_available"
        )
    }

    /**
     * Treats a backward wall-clock jump (negative elapsed time) as "not recent"
     * so a corrected clock cannot silence future update prompts indefinitely.
     */
    private fun promptedRecently(inputs: Inputs, policy: Policy): Boolean {
        val last = inputs.lastPromptAtMillis ?: return false
        val elapsed = inputs.nowMillis - last
        return elapsed >= 0L && elapsed < policy.repromptIntervalMs
    }
}
