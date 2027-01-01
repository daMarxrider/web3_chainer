package app.chainer

import android.app.Activity
import android.view.WindowManager.LayoutParams.FLAG_SECURE
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin

@InvokeArg
class ProtectArgs {
  var on: Boolean = false
}

/** Keeps the window out of screenshots, screen recordings and the recent-apps view while `on`. */
@TauriPlugin
class ScreenPlugin(private val activity: Activity) : Plugin(activity) {
  @Command
  fun protect(invoke: Invoke) {
    val on = invoke.parseArgs(ProtectArgs::class.java).on
    activity.runOnUiThread {
      if (on) activity.window.addFlags(FLAG_SECURE) else activity.window.clearFlags(FLAG_SECURE)
      // Answered only now, so the page can wait for it before it shows anything.
      invoke.resolve()
    }
  }
}
