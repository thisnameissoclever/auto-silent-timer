package com.vibes.autosilenttimer

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Typeface
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.LayoutInflater
import android.view.View
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.annotation.ColorRes
import androidx.annotation.StringRes
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import com.google.android.material.snackbar.Snackbar
import com.vibes.autosilenttimer.databinding.ActivityMainBinding
import com.vibes.autosilenttimer.databinding.ItemPermissionRowBinding
import java.text.DateFormat
import java.util.Date
import kotlin.math.abs

/**
 * Main control and onboarding screen.
 *
 * Owns [Prefs.monitoringEnabled] and the prompt filter flags, deep-links to
 * system permission screens, shows a live countdown while resumed, and surfaces
 * dismissible notices when Android kills the monitoring process ([ProcessDeath]).
 */
class MainActivity : AppCompatActivity() {

    private enum class PermissionKey(
        @StringRes val titleRes: Int,
        @StringRes val descRes: Int,
        val isRequired: Boolean
    ) {
        OVERLAY(
            R.string.perm_overlay_title,
            R.string.perm_overlay_desc,
            isRequired = true
        ),
        DND(
            R.string.perm_dnd_title,
            R.string.perm_dnd_desc,
            isRequired = true
        ),
        NOTIFICATIONS(
            R.string.perm_notifications_title,
            R.string.perm_notifications_desc,
            isRequired = false
        ),
        EXACT_ALARM(
            R.string.perm_exact_alarm_title,
            R.string.perm_exact_alarm_desc,
            isRequired = false
        ),
        BATTERY(
            R.string.perm_battery_title,
            R.string.perm_battery_desc,
            isRequired = false
        )
    }

    private lateinit var binding: ActivityMainBinding
    private lateinit var prefs: Prefs
    private lateinit var playUpdateController: PlayAppUpdateController
    private var updateReadySnackbar: Snackbar? = null

    private val handler = Handler(Looper.getMainLooper())

    /** Prevents programmatic switch updates from triggering listener side effects. */
    private var updatingUi = false

    /** Accordion starts collapsed on each launch and survives 1-second status ticks. */
    private var permissionsExpanded = false

    private val segmentNormalTypeface: Typeface =
        Typeface.create("sans-serif-medium", Typeface.NORMAL)
    private val segmentBoldTypeface: Typeface =
        Typeface.create("sans-serif", Typeface.BOLD)

    /** Reusable accordion row views keyed by permission so ticks never re-inflate. */
    private val accordionRows = LinkedHashMap<PermissionKey, ItemPermissionRowBinding>()
    private val accordionDividers = ArrayList<View>()
    private var lastAccordionOrder: List<PermissionKey> = emptyList()

    /** Re-renders the status card (including the live countdown) roughly once a second. */
    private val ticker = object : Runnable {
        override fun run() {
            refreshStatus()
            handler.postDelayed(this, TICK_INTERVAL_MS)
        }
    }

    private val notificationsLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) {
            refreshPermissions()
            maybeAutoStartMonitoring()
            refreshStatus()
        }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityMainBinding.inflate(layoutInflater)
        setContentView(binding.root)
        prefs = Prefs(this)
        playUpdateController = PlayAppUpdateController(
            activity = this,
            prefs = prefs,
            onUpdateDownloaded = ::showUpdateReadySnackbar,
            onUpdateNotReady = ::dismissUpdateReadySnackbar
        )

        setupEdgeToEdge()
        initAccordionRows()
        wireControls()
        syncFilterSwitches()
        updateAccordionVisibility(animateChevron = false)
    }

    override fun onStart() {
        super.onStart()
        playUpdateController.onStart()
    }

    override fun onResume() {
        super.onResume()
        syncFilterSwitches()
        refreshPermissions()
        maybeAutoStartMonitoring()
        playUpdateController.checkForUpdate()
        handler.removeCallbacks(ticker)
        handler.post(ticker)
    }

    override fun onPause() {
        super.onPause()
        handler.removeCallbacks(ticker)
    }

    override fun onStop() {
        playUpdateController.onStop()
        super.onStop()
    }

    override fun onDestroy() {
        dismissUpdateReadySnackbar()
        super.onDestroy()
    }

    private fun showUpdateReadySnackbar() {
        if (isFinishing || isDestroyed) return
        if (updateReadySnackbar?.isShownOrQueued == true) return
        updateReadySnackbar = Snackbar.make(
            binding.root,
            R.string.msg_update_ready,
            Snackbar.LENGTH_INDEFINITE
        ).apply {
            setBackgroundTint(color(R.color.tonal_bg))
            setTextColor(color(R.color.text_primary))
            setActionTextColor(color(R.color.brand_primary_text))
            setAction(R.string.action_restart) {
                playUpdateController.completeUpdate()
            }
            show()
        }
    }

    private fun dismissUpdateReadySnackbar() {
        updateReadySnackbar?.dismiss()
        updateReadySnackbar = null
    }

    private fun setupEdgeToEdge() {
        WindowCompat.setDecorFitsSystemWindows(window, false)
        val isDark =
            (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
                Configuration.UI_MODE_NIGHT_YES
        WindowInsetsControllerCompat(window, window.decorView).apply {
            isAppearanceLightStatusBars = !isDark
            isAppearanceLightNavigationBars = !isDark
        }

        val scroll = binding.mainScroll
        val baseLeft = scroll.paddingLeft
        val baseTop = scroll.paddingTop
        val baseRight = scroll.paddingRight
        val baseBottom = scroll.paddingBottom
        ViewCompat.setOnApplyWindowInsetsListener(scroll) { view, windowInsets ->
            val insets = windowInsets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
            )
            view.setPadding(
                baseLeft + insets.left,
                baseTop + insets.top,
                baseRight + insets.right,
                baseBottom + insets.bottom
            )
            windowInsets
        }
    }

    private fun wireControls() {
        binding.switchMonitoring.setOnCheckedChangeListener { _, isChecked ->
            if (!updatingUi) onMonitoringToggled(isChecked)
        }
        binding.switchScreenOn.setOnCheckedChangeListener { _, isChecked ->
            if (!updatingUi) prefs.onlyPromptWhenScreenOn = isChecked
        }
        binding.switchSkipWifi.setOnCheckedChangeListener { _, isChecked ->
            if (!updatingUi) prefs.skipWifiRoutines = isChecked
        }
        timeoutSegments().forEach { (seconds, segment) ->
            segment.setOnClickListener {
                prefs.promptTimeoutSeconds = seconds
                renderTimeoutSelection()
            }
        }

        binding.btnRestoreSound.setOnClickListener { onRestoreSoundClicked() }
        binding.btnStopTimer.setOnClickListener { onStopTimerClicked() }
        binding.btnDismissKill.setOnClickListener {
            if (prefs.lastKillAt > 0L) {
                prefs.dismissedKillAt = prefs.lastKillAt
            }
            refreshStatus()
        }
        binding.btnKillAction.setOnClickListener { onBatteryButtonClicked() }

        binding.btnPermissionsToggle.setOnClickListener {
            permissionsExpanded = !permissionsExpanded
            updateAccordionVisibility(animateChevron = true)
        }
    }

    private fun initAccordionRows() {
        val inflater = LayoutInflater.from(this)
        val dividerHeight = resources.displayMetrics.density.toInt().coerceAtLeast(1)
        PermissionKey.entries.forEach { key ->
            val rowBinding = ItemPermissionRowBinding.inflate(
                inflater,
                binding.permissionsListContainer,
                false
            )
            rowBinding.permRowTitle.setText(key.titleRes)
            rowBinding.permRowDesc.setText(key.descRes)
            rowBinding.permRowButton.setOnClickListener { onPermissionAction(key) }
            accordionRows[key] = rowBinding

            val divider = View(this).apply {
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    dividerHeight
                )
                setBackgroundColor(color(R.color.divider))
            }
            accordionDividers.add(divider)
        }
    }

    private fun syncFilterSwitches() {
        updatingUi = true
        binding.switchScreenOn.isChecked = prefs.onlyPromptWhenScreenOn
        binding.switchSkipWifi.isChecked = prefs.skipWifiRoutines
        updatingUi = false
        renderTimeoutSelection()
    }

    private fun timeoutSegments(): List<Pair<Int, TextView>> = listOf(
        5 to binding.timeout5s,
        10 to binding.timeout10s,
        15 to binding.timeout15s,
        30 to binding.timeout30s,
        0 to binding.timeoutOff
    )

    private fun renderTimeoutSelection() {
        val selectedSeconds = prefs.promptTimeoutSeconds
        timeoutSegments().forEach { (seconds, segment) ->
            val isSelected = seconds == selectedSeconds
            if (isSelected) {
                segment.setBackgroundResource(R.drawable.bg_unit_segment_active)
                segment.setTextColor(color(R.color.white))
                segment.typeface = segmentBoldTypeface
            } else {
                segment.background = null
                segment.setTextColor(color(R.color.seg_text))
                segment.typeface = segmentNormalTypeface
            }
            segment.isSelected = isSelected
        }
    }

    /**
     * Auto-starts monitoring when the user intends it on ([Prefs.monitoringEnabled],
     * which defaults to true) and both required permissions are granted.
     */
    private fun maybeAutoStartMonitoring() {
        MonitorService.startIfEnabled(this)
    }

    // region Monitoring and timer actions

    private fun onMonitoringToggled(enable: Boolean) {
        if (!enable) {
            prefs.monitoringEnabled = false
            MonitorService.stop(this)
            toast(R.string.msg_monitoring_stopped)
            refreshStatus()
            return
        }

        if (!hasRequiredPermissions()) {
            updatingUi = true
            binding.switchMonitoring.isChecked = false
            updatingUi = false
            toast(R.string.msg_permission_required)
            refreshPermissions()
            refreshStatus()
            return
        }

        prefs.monitoringEnabled = true
        MonitorService.start(this)

        val recommendedMissing =
            !Permissions.hasPostNotifications(this) ||
                !Permissions.canScheduleExactAlarms(this) ||
                !Permissions.hasUnrestrictedBattery(this)
        toast(
            if (recommendedMissing) R.string.msg_recommended_permissions
            else R.string.msg_monitoring_started
        )
        refreshStatus()
    }

    private fun onRestoreSoundClicked() {
        TimerController.restoreSound(this, alerted = false)
        toast(R.string.msg_sound_restored)
        refreshStatus()
    }

    private fun onStopTimerClicked() {
        TimerController.stopTimer(this)
        toast(R.string.msg_timer_stopped)
        refreshStatus()
    }

    // endregion

    // region Permission actions

    private fun onPermissionAction(key: PermissionKey) {
        when (key) {
            PermissionKey.OVERLAY -> openSettings(Permissions.overlaySettingsIntent(this))
            PermissionKey.DND -> openSettings(Permissions.dndAccessSettingsIntent())
            PermissionKey.NOTIFICATIONS -> requestNotificationsPermission()
            PermissionKey.EXACT_ALARM -> openSettings(Permissions.exactAlarmSettingsIntent(this))
            PermissionKey.BATTERY -> onBatteryButtonClicked()
        }
    }

    private fun requestNotificationsPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            refreshPermissions()
            return
        }
        if (Permissions.hasPostNotifications(this)) {
            refreshPermissions()
        } else {
            notificationsLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }

    private fun onBatteryButtonClicked() {
        if (Permissions.isBackgroundRestricted(this)) {
            toast(R.string.msg_battery_restricted)
            openSettings(Permissions.appDetailsIntent(this))
            return
        }
        try {
            startActivity(Permissions.batteryExemptionIntent(this))
        } catch (e: ActivityNotFoundException) {
            openSettings(Permissions.batteryOptimizationListIntent())
        } catch (e: SecurityException) {
            openSettings(Permissions.batteryOptimizationListIntent())
        }
    }

    private fun openSettings(intent: Intent) {
        try {
            startActivity(intent)
        } catch (e: ActivityNotFoundException) {
            toast(R.string.msg_settings_unavailable)
        } catch (e: SecurityException) {
            toast(R.string.msg_settings_unavailable)
        }
    }

    private fun isGranted(key: PermissionKey): Boolean = when (key) {
        PermissionKey.OVERLAY -> Permissions.canDrawOverlays(this)
        PermissionKey.DND -> Permissions.hasDndAccess(this)
        PermissionKey.NOTIFICATIONS -> Permissions.hasPostNotifications(this)
        PermissionKey.EXACT_ALARM -> Permissions.canScheduleExactAlarms(this)
        PermissionKey.BATTERY -> Permissions.hasUnrestrictedBattery(this)
    }

    private fun hasRequiredPermissions(): Boolean =
        Permissions.canDrawOverlays(this) && Permissions.hasDndAccess(this)

    // endregion

    // region UI refresh

    private fun refreshStatus() {
        val enabled = prefs.monitoringEnabled
        val permsReady = hasRequiredPermissions()
        val wanted = enabled && permsReady
        val running = wanted && MonitorService.isRunning

        when {
            !permsReady -> {
                applyStatusPill(
                    R.string.status_monitoring_setup,
                    R.color.warn_pill_bg,
                    R.color.warn_dot,
                    R.color.warn_text
                )
                binding.switchMonitoring.visibility = View.GONE
            }
            running -> {
                applyStatusPill(
                    R.string.status_monitoring_on,
                    R.color.status_ok_bg,
                    R.color.status_ok_dot,
                    R.color.status_ok_text
                )
                setMonitoringSwitchVisible(checked = true)
            }
            wanted -> {
                applyStatusPill(
                    R.string.status_monitoring_starting,
                    R.color.status_off_bg,
                    R.color.status_off_dot,
                    R.color.status_off_text
                )
                setMonitoringSwitchVisible(checked = true)
            }
            else -> {
                applyStatusPill(
                    R.string.status_monitoring_off,
                    R.color.status_off_bg,
                    R.color.status_off_dot,
                    R.color.status_off_text
                )
                setMonitoringSwitchVisible(checked = false)
            }
        }

        val endAt = prefs.timerEndAtMillis
        val remaining = endAt - System.currentTimeMillis()
        val timerActive = endAt > 0L && remaining > 0L

        if (timerActive) {
            binding.timerBlock.visibility = View.VISIBLE
            binding.statusTimer.text = formatRemaining(remaining)
            binding.statusTimerUntil.text =
                getString(R.string.status_timer_until_format, formatClock(endAt, remaining))

            val totalDurationMs = prefs.timerDurationMillis
            if (totalDurationMs > 0L) {
                binding.timerProgress.visibility = View.VISIBLE
                binding.timerProgress.progress =
                    computeTimerProgressPermille(remaining, totalDurationMs)
            } else {
                // Never invent a fake bar when the original duration is unknown.
                binding.timerProgress.visibility = View.GONE
            }
        } else {
            binding.timerBlock.visibility = View.GONE
        }

        when {
            !permsReady -> {
                binding.statusIdle.setText(R.string.status_monitoring_pending)
                binding.statusIdle.visibility = View.VISIBLE
            }
            wanted && !timerActive -> {
                binding.statusIdle.setText(R.string.status_timer_none)
                binding.statusIdle.visibility = View.VISIBLE
            }
            else -> binding.statusIdle.visibility = View.GONE
        }

        renderLastKill(running)
    }

    private fun applyStatusPill(
        @StringRes textRes: Int,
        @ColorRes bgColorRes: Int,
        @ColorRes dotColorRes: Int,
        @ColorRes textColorRes: Int
    ) {
        binding.statusMonitoring.setText(textRes)
        binding.statusMonitoring.setTextColor(color(textColorRes))
        binding.statusPill.backgroundTintList = ColorStateList.valueOf(color(bgColorRes))
        binding.statusDot.backgroundTintList = ColorStateList.valueOf(color(dotColorRes))
    }

    private fun setMonitoringSwitchVisible(checked: Boolean) {
        binding.switchMonitoring.visibility = View.VISIBLE
        if (binding.switchMonitoring.isChecked != checked) {
            updatingUi = true
            binding.switchMonitoring.isChecked = checked
            updatingUi = false
        }
    }

    private fun renderLastKill(running: Boolean) {
        val cause = prefs.lastKillCause?.let { name ->
            runCatching { KillCause.valueOf(name) }.getOrNull()
        }
        val killedAt = prefs.lastKillAt
        if (cause == null || killedAt <= 0L || killedAt == prefs.dismissedKillAt) {
            binding.cardKillNotice.visibility = View.GONE
            return
        }

        binding.txtKillTitle.setText(killNoticeTitleRes(cause))
        val formattedTime = formatClock(killedAt, System.currentTimeMillis() - killedAt)
        binding.txtKillTime.text = getString(
            if (running) R.string.kill_notice_time_running else R.string.kill_notice_time_only,
            formattedTime
        )
        binding.btnKillAction.visibility =
            if (!Permissions.hasUnrestrictedBattery(this)) View.VISIBLE else View.GONE
        binding.cardKillNotice.visibility = View.VISIBLE
    }

    @StringRes
    private fun killNoticeTitleRes(cause: KillCause): Int = when (cause) {
        KillCause.BATTERY -> R.string.kill_notice_title_battery
        KillCause.USER -> R.string.kill_notice_title_user
        KillCause.UPDATED -> R.string.kill_notice_title_updated
        KillCause.MEMORY -> R.string.kill_notice_title_memory
        KillCause.CRASH -> R.string.kill_notice_title_crash
        KillCause.SYSTEM -> R.string.kill_notice_title_system
        KillCause.RESTART_REFUSED -> R.string.kill_notice_title_restart_refused
        KillCause.UNKNOWN -> R.string.kill_notice_title_unknown
    }

    private fun refreshPermissions() {
        val states = PermissionKey.entries.associateWith { isGranted(it) }
        val permsReady = states[PermissionKey.OVERLAY] == true && states[PermissionKey.DND] == true

        binding.cardPermissionsSetup.visibility = if (permsReady) View.GONE else View.VISIBLE
        binding.cardPermissionsAccordion.visibility = if (permsReady) View.VISIBLE else View.GONE

        if (!permsReady) {
            bindPermissionRow(
                binding.setupOverlayRow,
                PermissionKey.OVERLAY,
                granted = states[PermissionKey.OVERLAY] == true,
                showDescription = true,
                accentButton = true
            )
            bindPermissionRow(
                binding.setupDndRow,
                PermissionKey.DND,
                granted = states[PermissionKey.DND] == true,
                showDescription = true,
                accentButton = true
            )
            bindPermissionRow(
                binding.setupNotificationsRow,
                PermissionKey.NOTIFICATIONS,
                granted = states[PermissionKey.NOTIFICATIONS] == true,
                showDescription = true,
                accentButton = false
            )
            bindPermissionRow(
                binding.setupExactAlarmRow,
                PermissionKey.EXACT_ALARM,
                granted = states[PermissionKey.EXACT_ALARM] == true,
                showDescription = true,
                accentButton = false
            )
            bindPermissionRow(
                binding.setupBatteryRow,
                PermissionKey.BATTERY,
                granted = states[PermissionKey.BATTERY] == true,
                showDescription = true,
                accentButton = false
            )
            return
        }

        val total = PermissionKey.entries.size
        val grantedCount = states.values.count { it }
        val allGranted = grantedCount == total
        binding.imgPermissionsHeaderIcon.setImageResource(
            if (allGranted) R.drawable.ic_check_circle else R.drawable.ic_warn_circle
        )
        binding.imgPermissionsHeaderIcon.imageTintList = ColorStateList.valueOf(
            color(if (allGranted) R.color.status_ok_icon else R.color.warn_text)
        )
        binding.txtPermissionsSummary.text = if (allGranted) {
            getString(R.string.perm_summary_all_format, total)
        } else {
            getString(R.string.perm_summary_partial_format, grantedCount, total)
        }

        val orderedKeys = PermissionKey.entries.sortedBy { if (states[it] == true) 1 else 0 }
        if (orderedKeys != lastAccordionOrder) {
            val container = binding.permissionsListContainer
            container.removeAllViews()
            orderedKeys.forEachIndexed { index, key ->
                container.addView(accordionDividers[index])
                container.addView(accordionRows.getValue(key).root)
            }
            lastAccordionOrder = orderedKeys
        }

        orderedKeys.forEach { key ->
            val granted = states[key] == true
            bindPermissionRow(
                accordionRows.getValue(key),
                key,
                granted = granted,
                showDescription = !granted,
                accentButton = false
            )
        }
    }

    private fun bindPermissionRow(
        row: ItemPermissionRowBinding,
        key: PermissionKey,
        granted: Boolean,
        showDescription: Boolean,
        accentButton: Boolean
    ) {
        row.permRowTitle.setText(key.titleRes)
        row.permRowDesc.setText(key.descRes)
        row.permRowDesc.visibility = if (showDescription) View.VISIBLE else View.GONE

        row.permRowButton.visibility = if (granted) View.GONE else View.VISIBLE
        row.permRowCheck.visibility = if (granted) View.VISIBLE else View.GONE

        if (!granted) {
            val strokeColor =
                color(if (accentButton) R.color.brand_primary_border else R.color.outline_border)
            val textColor =
                color(if (accentButton) R.color.brand_primary_text else R.color.outline_text)
            row.permRowButton.strokeColor = ColorStateList.valueOf(strokeColor)
            row.permRowButton.setTextColor(textColor)
            row.permRowButton.setOnClickListener { onPermissionAction(key) }
        }
    }

    private fun updateAccordionVisibility(animateChevron: Boolean) {
        binding.permissionsListContainer.visibility =
            if (permissionsExpanded) View.VISIBLE else View.GONE
        val targetRotation = if (permissionsExpanded) 180f else 0f
        if (animateChevron) {
            binding.imgPermissionsChevron.animate()
                .rotation(targetRotation)
                .setDuration(CHEVRON_ANIM_MS)
                .start()
        } else {
            binding.imgPermissionsChevron.rotation = targetRotation
        }
    }

    // endregion

    // region Helpers

    /** Formats a duration like "1d 2h 3m 4s", trimming leading zero units. */
    private fun formatRemaining(ms: Long): String {
        var totalSeconds = ms / 1_000L
        val days = totalSeconds / 86_400L
        totalSeconds %= 86_400L
        val hours = totalSeconds / 3_600L
        totalSeconds %= 3_600L
        val minutes = totalSeconds / 60L
        val seconds = totalSeconds % 60L
        return buildString {
            if (days > 0L) append("${days}d ")
            if (days > 0L || hours > 0L) append("${hours}h ")
            if (days > 0L || hours > 0L || minutes > 0L) append("${minutes}m ")
            append("${seconds}s")
        }
    }

    /**
     * Wall-clock time; includes the date when [distanceMs] (how far from now, in
     * either direction) is more than a day.
     */
    private fun formatClock(at: Long, distanceMs: Long): String {
        val format = if (abs(distanceMs) >= DAY_MS) {
            DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT)
        } else {
            DateFormat.getTimeInstance(DateFormat.SHORT)
        }
        return format.format(Date(at))
    }

    private fun color(@ColorRes resId: Int): Int = ContextCompat.getColor(this, resId)

    private fun toast(@StringRes resId: Int) {
        Toast.makeText(this, resId, Toast.LENGTH_SHORT).show()
    }

    // endregion

    companion object {
        private const val TICK_INTERVAL_MS = 1_000L
        private const val DAY_MS = 86_400_000L
        private const val CHEVRON_ANIM_MS = 160L
    }
}
