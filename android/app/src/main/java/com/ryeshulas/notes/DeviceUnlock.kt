package com.ryeshulas.notes

import android.app.Activity
import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.hardware.biometrics.BiometricManager
import android.hardware.biometrics.BiometricPrompt
import android.os.Build
import android.os.CancellationSignal
import org.json.JSONObject

/**
 * Unlocking a locked note with the phone's own lock: fingerprint (or face), or the phone's PIN / pattern /
 * password. Answers {ok: true} or {error: "..."} ("cancelled" when the person backs out, "no-lock" when
 * the phone has no screen lock set up).
 */
object DeviceUnlock {
    const val REQ_CONFIRM = 6
    private var pending: ((JSONObject) -> Unit)? = null

    fun start(act: Activity, title: String, done: (JSONObject) -> Unit) {
        val km = act.getSystemService(Context.KEYGUARD_SERVICE) as KeyguardManager
        if (!km.isDeviceSecure) { done(JSONObject().put("error", "no-lock")); return }
        when {
            Build.VERSION.SDK_INT >= 30 -> prompt(act, title, done) {
                setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG or BiometricManager.Authenticators.DEVICE_CREDENTIAL)
            }
            Build.VERSION.SDK_INT >= 29 -> prompt(act, title, done) {
                @Suppress("DEPRECATION") setDeviceCredentialAllowed(true)
            }
            else -> {
                // Android 8-9: the system's "confirm your PIN / pattern" screen
                @Suppress("DEPRECATION")
                val i: Intent? = km.createConfirmDeviceCredentialIntent(title, "Unlock this note")
                if (i == null) { done(JSONObject().put("error", "no-lock")); return }
                pending = done
                act.startActivityForResult(i, REQ_CONFIRM)
            }
        }
    }

    /** Result of the Android 8-9 confirm screen (from MainActivity.onActivityResult). */
    fun onResult(ok: Boolean) {
        val cb = pending ?: return
        pending = null
        cb(if (ok) JSONObject().put("ok", true) else JSONObject().put("error", "cancelled"))
    }

    private fun prompt(act: Activity, title: String, done: (JSONObject) -> Unit, setup: BiometricPrompt.Builder.() -> Unit) {
        val prompt = BiometricPrompt.Builder(act)
            .setTitle(title)
            .setSubtitle("Use your fingerprint or phone PIN")
            .apply(setup)
            .build()
        prompt.authenticate(CancellationSignal(), act.mainExecutor, object : BiometricPrompt.AuthenticationCallback() {
            override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                done(JSONObject().put("ok", true))
            }
            override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                val cancelled = errorCode == BiometricPrompt.BIOMETRIC_ERROR_USER_CANCELED ||
                    errorCode == BiometricPrompt.BIOMETRIC_ERROR_CANCELED
                done(JSONObject().put("error", if (cancelled) "cancelled" else errString.toString()))
            }
        })
    }
}
