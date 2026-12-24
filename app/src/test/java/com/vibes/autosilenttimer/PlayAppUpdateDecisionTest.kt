package com.vibes.autosilenttimer

import com.google.android.play.core.install.model.InstallStatus as PlayInstallStatus
import com.google.android.play.core.install.model.UpdateAvailability
import com.vibes.autosilenttimer.PlayAppUpdateDecision.Action
import com.vibes.autosilenttimer.PlayAppUpdateDecision.Availability
import com.vibes.autosilenttimer.PlayAppUpdateDecision.Inputs
import com.vibes.autosilenttimer.PlayAppUpdateDecision.InstallStatus
import org.junit.Assert.assertEquals
import org.junit.Test

class PlayAppUpdateDecisionTest {

    private val now = 1_800_000_000_000L
    private val dayMs = PlayAppUpdateDecision.DEFAULT_REPROMPT_INTERVAL_MS

    private fun inputs(
        availability: Availability = Availability.AVAILABLE,
        installStatus: InstallStatus = InstallStatus.NONE,
        flexibleAllowed: Boolean = true,
        priority: Int = 0,
        lastPromptAtMillis: Long? = null,
        nowMillis: Long = now
    ) = Inputs(
        availability = availability,
        installStatus = installStatus,
        flexibleAllowed = flexibleAllowed,
        priority = priority,
        lastPromptAtMillis = lastPromptAtMillis,
        nowMillis = nowMillis
    )

    @Test
    fun downloadedUpdateAlwaysShowsRestartPrompt() {
        val decision = PlayAppUpdateDecision.decide(
            inputs(
                availability = Availability.NOT_AVAILABLE,
                installStatus = InstallStatus.DOWNLOADED,
                flexibleAllowed = false,
                lastPromptAtMillis = now - 1_000L
            )
        )
        assertEquals(Action.SHOW_INSTALL_READY, decision.action)
        assertEquals("flexible_downloaded", decision.reason)
    }

    @Test
    fun inProgressAndActiveDownloadsDoNotReprompt() {
        assertEquals(
            "update_in_progress",
            PlayAppUpdateDecision.decide(
                inputs(availability = Availability.DEVELOPER_TRIGGERED_IN_PROGRESS)
            ).reason
        )
        listOf(
            InstallStatus.PENDING,
            InstallStatus.DOWNLOADING,
            InstallStatus.INSTALLING
        ).forEach { status ->
            val decision = PlayAppUpdateDecision.decide(inputs(installStatus = status))
            assertEquals(Action.NONE, decision.action)
            assertEquals("download_in_progress", decision.reason)
        }
    }

    @Test
    fun unavailableUnknownOrDisallowedStayQuiet() {
        assertEquals(
            "availability_unknown",
            PlayAppUpdateDecision.decide(inputs(availability = Availability.UNKNOWN)).reason
        )
        assertEquals(
            "not_available",
            PlayAppUpdateDecision.decide(inputs(availability = Availability.NOT_AVAILABLE)).reason
        )
        assertEquals(
            "flexible_not_allowed",
            PlayAppUpdateDecision.decide(inputs(flexibleAllowed = false)).reason
        )
    }

    @Test
    fun promptsImmediatelyWhenNeverShownAndRespectsCooldown() {
        val first = PlayAppUpdateDecision.decide(inputs(lastPromptAtMillis = null))
        assertEquals(Action.START_FLEXIBLE, first.action)
        assertEquals("update_available", first.reason)

        val recent = PlayAppUpdateDecision.decide(inputs(lastPromptAtMillis = now - dayMs + 1_000L))
        assertEquals(Action.NONE, recent.action)
        assertEquals("recently_prompted", recent.reason)

        val afterCooldown = PlayAppUpdateDecision.decide(inputs(lastPromptAtMillis = now - dayMs))
        assertEquals(Action.START_FLEXIBLE, afterCooldown.action)
        assertEquals("update_available", afterCooldown.reason)
    }

    @Test
    fun highPriorityBypassesCooldownAndBackwardClockJumpAllowsPrompt() {
        val nonUrgent = PlayAppUpdateDecision.decide(
            inputs(priority = 3, lastPromptAtMillis = now - 5_000L)
        )
        assertEquals(Action.NONE, nonUrgent.action)
        assertEquals("recently_prompted", nonUrgent.reason)

        val urgent = PlayAppUpdateDecision.decide(
            inputs(priority = 4, lastPromptAtMillis = now - 5_000L)
        )
        assertEquals(Action.START_FLEXIBLE, urgent.action)
        assertEquals("high_priority", urgent.reason)

        val clampedHigh = PlayAppUpdateDecision.decide(
            inputs(priority = 99, lastPromptAtMillis = now - 5_000L)
        )
        assertEquals(Action.START_FLEXIBLE, clampedHigh.action)
        assertEquals("high_priority", clampedHigh.reason)

        val backwardClock = PlayAppUpdateDecision.decide(
            inputs(priority = 0, lastPromptAtMillis = now + 60_000L)
        )
        assertEquals(Action.START_FLEXIBLE, backwardClock.action)
        assertEquals("update_available", backwardClock.reason)
    }

    @Test
    fun mapsPlayAvailabilityAndInstallStatusConstants() {
        assertEquals(
            Availability.AVAILABLE,
            PlayAppUpdateController.mapAvailability(UpdateAvailability.UPDATE_AVAILABLE)
        )
        assertEquals(
            Availability.NOT_AVAILABLE,
            PlayAppUpdateController.mapAvailability(UpdateAvailability.UPDATE_NOT_AVAILABLE)
        )
        assertEquals(
            Availability.DEVELOPER_TRIGGERED_IN_PROGRESS,
            PlayAppUpdateController.mapAvailability(
                UpdateAvailability.DEVELOPER_TRIGGERED_UPDATE_IN_PROGRESS
            )
        )
        assertEquals(Availability.UNKNOWN, PlayAppUpdateController.mapAvailability(99))

        assertEquals(
            InstallStatus.NONE,
            PlayAppUpdateController.mapInstallStatus(PlayInstallStatus.UNKNOWN)
        )
        assertEquals(
            InstallStatus.PENDING,
            PlayAppUpdateController.mapInstallStatus(PlayInstallStatus.PENDING)
        )
        assertEquals(
            InstallStatus.DOWNLOADING,
            PlayAppUpdateController.mapInstallStatus(PlayInstallStatus.DOWNLOADING)
        )
        assertEquals(
            InstallStatus.DOWNLOADED,
            PlayAppUpdateController.mapInstallStatus(PlayInstallStatus.DOWNLOADED)
        )
        assertEquals(
            InstallStatus.INSTALLING,
            PlayAppUpdateController.mapInstallStatus(PlayInstallStatus.INSTALLING)
        )
        assertEquals(
            InstallStatus.INSTALLED,
            PlayAppUpdateController.mapInstallStatus(PlayInstallStatus.INSTALLED)
        )
        assertEquals(
            InstallStatus.FAILED,
            PlayAppUpdateController.mapInstallStatus(PlayInstallStatus.FAILED)
        )
        assertEquals(
            InstallStatus.CANCELED,
            PlayAppUpdateController.mapInstallStatus(PlayInstallStatus.CANCELED)
        )
        assertEquals(InstallStatus.UNKNOWN, PlayAppUpdateController.mapInstallStatus(99))
    }
}
