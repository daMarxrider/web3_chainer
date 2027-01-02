import { invoke } from '@tauri-apps/api/core'
import { inTauri } from './fingerprint.ts'

/**
 * Keeps the app out of screenshots and the recent-apps view while `on` (ScreenPlugin.kt). Android
 * only; elsewhere it does nothing. For windows that show a seed phrase or a private key, and only
 * while they do. A failure is logged and not shown: the words must still be readable to write down.
 */
export async function protectScreen(on: boolean): Promise<void> {
  if (!inTauri) return
  try {
    await invoke('screen_protect', { on })
  } catch (err) {
    console.warn('The screen protection could not be changed:', err)
  }
}
