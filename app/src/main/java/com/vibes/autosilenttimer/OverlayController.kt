package com.vibes.autosilenttimer

import android.content.Context
import android.content.res.ColorStateList
import android.graphics.PixelFormat
import android.graphics.Typeface
import android.os.Handler
import android.os.Looper
import android.view.ContextThemeWrapper
import android.view.Gravity
import android.view.KeyEvent
import android.view.LayoutInflater
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.TextView
import android.widget.Toast
import androidx.annotation.ColorRes
import androidx.core.content.ContextCompat
import androidx.core.widget.addTextChangedListener
import com.google.android.material.button.MaterialButton
import com.vibes.autosilenttimer.databinding.OverlaySilentPromptBinding
import java.text.DateFormat
import java.util.Date

/**
 * Owns the full-screen `WindowManager` overlay shown when the user switches to
 * vibrate or silent mode.
 *
 * The dimmed background is provided by the window itself (`FLAG_DIM_BEHIND`).
 * This controller inflates a centered DayNight card offering a 3x2 grid of quick
 * presets and a custom duration row with a 3-way unit picker. Selecting a preset
 * clears the custom amount, and entering a positive custom amount clears the
 * selected preset. When configured, an untouched prompt auto-dismisses after
 * [Prefs.promptTimeoutSeconds] as if the user tapped Stay silent.
 *
 * @param context  the service [Context] the overlay is hosted from.
 * @param onOk     invoked with the chosen duration in milliseconds (always > 0).
 * @param onCancel invoked when the user cancels (button, tap-outside, BACK, or timeout).
 */
class OverlayController(
    private val context: Context,
    private val onOk: (Long) -> Unit,
    private val onCancel: () -> Unit
) {

    private val windowManager =
        context.getSystemService(Context.WINDOW_SERVICE) as WindowManager

    private var activeThemeContext: Context = context

    private var rootView: View? = null

    private val autoDismissHandler = Handler(Looper.getMainLooper())
    private var autoDismissRunnable: Runnable? = null

    /** Guards preset <-> custom mutual clearing from recursing. */
    private var suppressCustomClear = false

    private var selectedPresetMillis: Long? = null
    private var selectedUnit: TimeUnitOption = TimeUnitOption.HOURS
    private val unitNormalTypeface: Typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
    private val unitBoldTypeface: Typeface = Typeface.create("sans-serif", Typeface.BOLD)

    /** True while the overlay is currently attached to the window manager. */
    val isShowing: Boolean
        get() = rootView != null

    /** Shows the overlay. No-op if it is already showing. */
    fun show() {
        if (isShowing) return

        // Recreate the themed context on every show() so Dark/Light system mode
        // switches take effect without restarting MonitorService.
        val overlayContext = ContextThemeWrapper(context, R.style.Theme_AutoSilentTimer_Overlay)
        activeThemeContext = overlayContext

        val prefs = Prefs(context)
        selectedPresetMillis = null
        selectedUnit = TimeUnitOption.fromLabel(prefs.lastUnit)

        val binding = OverlaySilentPromptBinding.inflate(LayoutInflater.from(overlayContext))

        // Top-level container intercepts touch/key interactions to cancel auto-dismiss
        // before child buttons consume them, and treats BACK as a cancel.
        val container = object : FrameLayout(overlayContext) {
            override fun dispatchTouchEvent(ev: MotionEvent): Boolean {
                if (ev.actionMasked == MotionEvent.ACTION_DOWN) {
                    noteUserInteraction()
                }
                return super.dispatchTouchEvent(ev)
            }

            override fun dispatchKeyEvent(event: KeyEvent): Boolean {
                if (event.keyCode == KeyEvent.KEYCODE_BACK &&
                    event.action == KeyEvent.ACTION_UP
                ) {
                    onCancel()
                    return true
                }
                if (event.action == KeyEvent.ACTION_DOWN &&
                    event.keyCode != KeyEvent.KEYCODE_BACK &&
                    event.keyCode != KeyEvent.KEYCODE_VOLUME_DOWN &&
                    event.keyCode != KeyEvent.KEYCODE_VOLUME_UP &&
                    event.keyCode != KeyEvent.KEYCODE_VOLUME_MUTE
                ) {
                    // Ignore volume keys so holding or bouncing Volume Down to silence
                    // the phone does not cancel auto-dismiss before the user reads it.
                    noteUserInteraction()
                }
                return super.dispatchKeyEvent(event)
            }
        }
        container.isFocusableInTouchMode = true
        container.addView(
            binding.root,
            FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
        )

        setupPresets(binding)
        setupCustomRow(binding)
        applyLastDurationSelection(binding, prefs)
        setupButtons(binding)
        refreshSelectionUi(binding)

        // Tap on the transparent area outside the card cancels; the card itself is
        // clickable so taps inside it do not propagate to the root.
        binding.overlayRoot.setOnClickListener { onCancel() }
        binding.card.setOnClickListener { /* swallow inner taps */ }

        rootView = container
        try {
            windowManager.addView(container, buildLayoutParams())
            container.requestFocus()
            promptTimeoutMillis(prefs.promptTimeoutSeconds)?.let { scheduleAutoDismiss(it) }
        } catch (e: Exception) {
            // e.g. missing SYSTEM_ALERT_WINDOW (BadTokenException): bail cleanly.
            cancelAutoDismiss()
            rootView = null
        }
    }

    /** Removes the overlay if showing. Safe to call when already dismissed. */
    fun dismiss() {
        cancelAutoDismiss()
        val view = rootView ?: return
        rootView = null
        try {
            windowManager.removeView(view)
        } catch (e: IllegalArgumentException) {
            // View was not attached; nothing to remove.
        }
    }

    private fun scheduleAutoDismiss(timeoutMillis: Long) {
        cancelAutoDismiss()
        val runnable = Runnable {
            autoDismissRunnable = null
            if (isShowing) {
                onCancel()
            }
        }
        autoDismissRunnable = runnable
        autoDismissHandler.postDelayed(runnable, timeoutMillis)
    }

    private fun cancelAutoDismiss() {
        autoDismissRunnable?.let { autoDismissHandler.removeCallbacks(it) }
        autoDismissRunnable = null
    }

    private fun noteUserInteraction() {
        cancelAutoDismiss()
    }

    private fun setupPresets(binding: OverlaySilentPromptBinding) {
        val buttons = presetButtons(binding)
        PRESETS.forEachIndexed { index, preset ->
            val button = buttons.getOrNull(index) ?: return@forEachIndexed
            button.text = preset.label
            button.tag = preset.millis
            button.setOnClickListener {
                noteUserInteraction()
                selectedPresetMillis = preset.millis
                suppressCustomClear = true
                binding.customAmount.text?.clear()
                suppressCustomClear = false
                refreshSelectionUi(binding)
            }
        }
    }

    private fun setupCustomRow(binding: OverlaySilentPromptBinding) {
        val segments = unitSegments(binding)
        TimeUnitOption.entries.forEachIndexed { index, unit ->
            val segment = segments.getOrNull(index) ?: return@forEachIndexed
            segment.text = unit.shortLabel
            segment.setOnClickListener {
                noteUserInteraction()
                selectedUnit = unit
                if (customAmountValue(binding) == null) {
                    binding.customAmount.requestFocus()
                }
                refreshSelectionUi(binding)
            }
        }

        binding.customAmount.addTextChangedListener {
            if (suppressCustomClear) return@addTextChangedListener
            noteUserInteraction()
            if (customAmountValue(binding) != null) {
                selectedPresetMillis = null
            }
            refreshSelectionUi(binding)
        }
    }

    private fun applyLastDurationSelection(binding: OverlaySilentPromptBinding, prefs: Prefs) {
        when (
            val selection = selectionFromLastDuration(
                prefs.lastDurationMillis,
                prefs.lastUnit
            )
        ) {
            LastDurationSelection.None -> Unit
            is LastDurationSelection.Preset -> {
                selectedPresetMillis = selection.millis
            }
            is LastDurationSelection.Custom -> {
                selectedUnit = selection.unit
                suppressCustomClear = true
                binding.customAmount.setText(selection.value.toString())
                binding.customAmount.setSelection(binding.customAmount.text?.length ?: 0)
                suppressCustomClear = false
            }
        }
    }

    private fun setupButtons(binding: OverlaySilentPromptBinding) {
        binding.buttonCancel.setOnClickListener { onCancel() }
        binding.buttonOk.setOnClickListener { handleOk(binding) }
    }

    private fun refreshSelectionUi(binding: OverlaySilentPromptBinding) {
        val customActive = customAmountValue(binding) != null

        presetButtons(binding).forEach { button ->
            val millis = button.tag as? Long
            val selected = !customActive && millis != null && millis == selectedPresetMillis
            val bgColor = color(if (selected) R.color.brand_primary else R.color.tile_bg)
            val strokeColor = color(if (selected) R.color.brand_primary else R.color.tile_border)
            val textColor = color(if (selected) R.color.white else R.color.tile_text)
            button.backgroundTintList = ColorStateList.valueOf(bgColor)
            button.strokeColor = ColorStateList.valueOf(strokeColor)
            button.setTextColor(textColor)
            button.isSelected = selected
        }

        binding.customAmount.setBackgroundResource(
            if (customActive) R.drawable.bg_custom_input_active else R.drawable.bg_custom_input
        )
        binding.customAmount.typeface = if (customActive) unitBoldTypeface else unitNormalTypeface

        val segments = unitSegments(binding)
        TimeUnitOption.entries.forEachIndexed { index, unit ->
            val segment = segments.getOrNull(index) ?: return@forEachIndexed
            val isSelected = unit == selectedUnit
            if (customActive && isSelected) {
                segment.setBackgroundResource(R.drawable.bg_unit_segment_active)
                segment.setTextColor(color(R.color.white))
                segment.typeface = unitBoldTypeface
                segment.isSelected = true
            } else {
                // Keep all custom unit labels uniformly muted while a preset is active
                // so no orphaned bold unit contradicts the selected preset above.
                segment.background = null
                segment.setTextColor(color(R.color.seg_text))
                segment.typeface = unitNormalTypeface
                segment.isSelected = false
            }
        }

        val millis = computeSelectedMillis(binding)
        if (millis > 0L) {
            binding.txtResumeTime.text = formatResumeLine(millis)
            binding.buttonOk.isEnabled = true
            binding.buttonOk.alpha = 1f
        } else {
            binding.txtResumeTime.setText(R.string.prompt_choose_duration)
            binding.buttonOk.isEnabled = false
            binding.buttonOk.alpha = 0.45f
        }
    }

    private fun handleOk(binding: OverlaySilentPromptBinding) {
        val millis = computeSelectedMillis(binding)
        if (millis <= 0L) {
            Toast.makeText(context, R.string.overlay_invalid_duration, Toast.LENGTH_SHORT).show()
            return
        }
        val prefs = Prefs(context)
        prefs.lastUnit = selectedUnit.label
        prefs.lastDurationMillis = millis
        onOk(millis)
    }

    private fun computeSelectedMillis(binding: OverlaySilentPromptBinding): Long {
        val customValue = customAmountValue(binding)
        if (customValue != null) {
            return computeMillis(customValue, selectedUnit)
        }
        return selectedPresetMillis?.takeIf { it > 0L } ?: -1L
    }

    private fun customAmountValue(binding: OverlaySilentPromptBinding): Long? {
        val parsed = binding.customAmount.text?.toString()?.trim()?.toLongOrNull() ?: return null
        return parsed.takeIf { it > 0L }
    }

    private fun formatResumeLine(durationMillis: Long): String {
        val nowMillis = System.currentTimeMillis()
        val resumeMillis = nowMillis + durationMillis
        val clock = DateFormat.getTimeInstance(DateFormat.SHORT).format(Date(resumeMillis))
        val dayOffset = computeResumeDayOffset(nowMillis, resumeMillis)
        return when (dayOffset) {
            0 -> context.getString(R.string.prompt_resume_today, clock)
            1 -> context.getString(R.string.prompt_resume_tomorrow, clock)
            else -> context.getString(R.string.prompt_resume_days, dayOffset, clock)
        }
    }

    private fun presetButtons(binding: OverlaySilentPromptBinding): List<MaterialButton> = listOf(
        binding.preset0,
        binding.preset1,
        binding.preset2,
        binding.preset3,
        binding.preset4,
        binding.preset5
    )

    private fun unitSegments(binding: OverlaySilentPromptBinding): List<TextView> = listOf(
        binding.unitMin,
        binding.unitHr,
        binding.unitDay
    )

    private fun color(@ColorRes resId: Int): Int = ContextCompat.getColor(activeThemeContext, resId)

    @Suppress("DEPRECATION")
    private fun buildLayoutParams(): WindowManager.LayoutParams =
        WindowManager.LayoutParams(
            WindowManager.LayoutParams.MATCH_PARENT,
            WindowManager.LayoutParams.MATCH_PARENT,
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            // Focusable (no FLAG_NOT_FOCUSABLE) so the EditText can take input;
            // FLAG_DIM_BEHIND dims everything behind the window.
            WindowManager.LayoutParams.FLAG_DIM_BEHIND,
            PixelFormat.TRANSLUCENT
        ).apply {
            dimAmount = 0.6f
            gravity = Gravity.CENTER
            softInputMode = WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE
        }
}
