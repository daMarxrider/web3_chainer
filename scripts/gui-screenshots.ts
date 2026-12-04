/**
 * Retakes the README's theme screenshots (docs/screenshots/<theme>.png): the Transfer screen with
 * ranked routes, once per theme, at 1280x900.
 *
 *   node scripts/gui-screenshots.ts
 *
 * Runs the real GUI in headless Chromium against the fake network of the browser tests, so the
 * pictures show sample data (a wallet with 1,000 USDC on Arbitrum and three made-up quotes) and can
 * be retaken on any machine without a wallet or a network. Needs chromium, like `npm run test:gui`.
 */
import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { browserMissing, lazyBrowser, ME, setUpApp, unlock } from '../apps/gui/test/browser/harness.ts'
import { standardWorld, TOKENS } from '../apps/gui/test/browser/worlds.ts'

const THEMES = ['modern', 'retro', 'smoked', 'night', 'ticket']
const OUT = fileURLToPath(new URL('../docs/screenshots/', import.meta.url))
const ZERO = '0x0000000000000000000000000000000000000000'

/** A wallet with USDC and a little ETH on Arbitrum, and three ways to Base; Across carries the "region" tag. */
const world = () =>
  standardWorld({
    balances: { [ME]: { [`arb:${TOKENS.usdcArb.address}`]: '1000000000', [`arb:${ZERO}`]: '10000000000000000' } },
    routes: [
      { from: 'USDC@arb', to: 'USDC@bas', tool: 'stargateV2', rate: 0.9991, gasUsd: 0.05, seconds: 60 },
      { from: 'USDC@arb', to: 'USDC@bas', tool: 'across', rate: 0.9987, gasUsd: 0.03, seconds: 12 },
      { from: 'USDC@arb', to: 'USDC@bas', tool: 'gnosis', rate: 0.998, gasUsd: 0.11, seconds: 1200 },
    ],
  })

async function capture(browser: ReturnType<typeof lazyBrowser>, theme: string): Promise<void> {
  const page = await browser.page(world())
  await page.open(await setUpApp({ lastChain: 'arb', theme }))
  await unlock(page)
  await page.click('.sheetlist button', 'Transfer')
  await page.fill('#f-fromSymbol', 'USDC')
  await page.fill('#f-amount', '250')
  await page.evaluate('document.querySelector("#f-amount").form.requestSubmit()')
  await page.waitFor('document.querySelectorAll("input[name=route]").length === 3')
  // Nothing focused or open: the picture shows the screen at rest, from its top.
  await page.evaluate('document.activeElement.blur(); document.querySelector("#sheet").scrollTop = 0')
  await page.waitFor('document.fonts.status === "loaded" && !document.querySelector(".combo-list:not([hidden])")')
  writeFileSync(`${OUT}${theme}.png`, await page.screenshot())
  console.log(`docs/screenshots/${theme}.png`)
  await page.close()
}

if (browserMissing) throw new Error(browserMissing)
const browser = lazyBrowser()
for (const theme of THEMES) await capture(browser, theme)
await browser.close()
