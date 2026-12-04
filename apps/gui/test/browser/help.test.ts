// The GUI in headless Chromium against the fake network: the guide on first start, the help
// buttons, and swapping tokens on one chain from the Transfer screen.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { browserMissing, lazyBrowser, ME, PASSWORD, setUpApp, unlock, type Page } from './harness.ts'
import { standardWorld, TOKENS } from './worlds.ts'
import type { World } from '../../../../testing/fakenet/world.ts'

const b = lazyBrowser()
// These tests are awaited one after the other at the top level, so the browser is closed by the last
// line of this file. An `after` hook here would run as soon as the first test is done.
const options = { skip: browserMissing }

interface TestContext {
  after: (fn: () => Promise<void>) => void
}
/** A page for one test, closed when the test ends; it must have made no request the fake network cannot answer and thrown nothing. */
async function pageFor(t: TestContext, world: World = standardWorld()): Promise<Page> {
  const page = await b.page(world)
  t.after(async () => {
    assert.deepEqual([page.unexpected, page.errors], [[], []])
    await page.close()
  })
  return page
}

const FIRST_START = { 'chainer/ui.json': JSON.stringify({ theme: 'modern', disclaimerAccepted: true, testMode: false }) }
const GUIDE_TITLE = 'document.querySelector(".guide .title")?.textContent'
const MARKED = 'document.querySelector(".guide-target")?.textContent.trim()'
const guideIs = (title: string) => `${GUIDE_TITLE} === ${JSON.stringify(title)}`
const savedGuideState = 'JSON.parse(localStorage.getItem("chainer/ui.json")).guide'

/** Makes the first wallet as a new user would, and unlocks it. */
async function firstWallet(page: Page): Promise<void> {
  await page.open(FIRST_START)
  await page.fill('input[name=password]', PASSWORD)
  await page.fill('input[name=password2]', PASSWORD)
  await page.evaluate('document.querySelector("input[name=password]").form.requestSubmit()')
  await page.waitFor('document.querySelector("#wrote")', 60_000)
  await page.click('#wrote')
  await page.click('button', 'Open the wallet')
  await unlock(page, PASSWORD, 60_000)
}
/** The main window of a wallet that is already set up; `guide` is what its preferences say about the guide. */
async function mainWindow(t: TestContext, guide?: 'pending' | 'done', phone = false): Promise<Page> {
  const page = await pageFor(t)
  if (phone) await page.phone()
  await page.open(await setUpApp({ lastChain: 'arb', guide }))
  await unlock(page)
  await page.waitFor('document.querySelector("#sheet .sheet-title")')
  return page
}
const next = (page: Page) => page.click('.guide button', 'Next')

// ---- the guide ----

await test('after the first wallet is made, the guide opens on Balances and marks that control', options, async (t) => {
  const page = await pageFor(t)
  await firstWallet(page)
  await page.waitFor(guideIs('Balances'))
  assert.equal(await page.evaluate(MARKED), 'Balances')
})

await test('a wallet that existed before the guide did is not shown it', options, async (t) => {
  const page = await mainWindow(t)
  assert.equal(await page.has('.guide'), false)
})

await test('Next moves the guide to Transfer and marks that control instead', options, async (t) => {
  const page = await mainWindow(t, 'pending')
  await next(page)
  assert.deepEqual([await page.evaluate(GUIDE_TITLE), await page.evaluate(MARKED)], ['Transfer', 'Transfer'])
})

await test('Back returns to the step before', options, async (t) => {
  const page = await mainWindow(t, 'pending')
  await next(page)
  await page.click('.guide button', 'Back')
  assert.equal(await page.evaluate(GUIDE_TITLE), 'Balances')
})

await test('the window stays usable while the guide is open', options, async (t) => {
  const page = await mainWindow(t, 'pending')
  await page.click('.sheetlist button', 'Transfer')
  await page.waitFor('document.querySelector("#sheet").dataset.screen === "transfer" && document.querySelector("#f-amount")')
  assert.equal(await page.has('.guide'), true)
})

await test('Skip ends the guide, and it does not come back after locking and unlocking', options, async (t) => {
  const page = await mainWindow(t, 'pending')
  await page.click('.guide button', 'Skip')
  await page.click('.sheetlist button', 'Lock')
  await unlock(page)
  await page.waitFor('document.querySelector("#sheet .sheet-title")')
  assert.deepEqual([await page.has('.guide'), await page.evaluate(savedGuideState)], [false, 'done'])
})

await test('Escape ends the guide', options, async (t) => {
  const page = await mainWindow(t, 'pending')
  await page.evaluate('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))')
  await page.waitFor(`${savedGuideState} === "done"`)
  assert.equal(await page.has('.guide'), false)
})

await test('the last step ends with Done, which closes the guide for good', options, async (t) => {
  const page = await mainWindow(t, 'pending')
  for (let step = 1; step < 6; step++) await next(page)
  assert.equal(await page.evaluate('document.querySelector(".guide-count").textContent'), '6 of 6')
  await page.click('.guide button', 'Done')
  await page.waitFor(`${savedGuideState} === "done"`)
  assert.equal(await page.has('.guide'), false)
})

await test('locking the wallet takes the guide off the screen but keeps it due', options, async (t) => {
  const page = await mainWindow(t, 'pending')
  await page.click('.sheetlist button', 'Lock')
  await page.waitFor('document.querySelector("#u1")')
  assert.deepEqual([await page.has('.guide'), await page.evaluate(savedGuideState)], [false, 'pending'])
})

await test('About shows the guide again from its first step', options, async (t) => {
  const page = await mainWindow(t, 'done')
  await page.click('.sheetlist button', 'About')
  await page.click('button', 'Show the guide')
  await page.waitFor(guideIs('Balances'))
  assert.equal(await page.evaluate('document.querySelector(".guide-count").textContent'), '1 of 6')
})

await test('on a phone the step about the other screens marks More, where they are', options, async (t) => {
  const page = await mainWindow(t, 'pending', true)
  await next(page)
  await next(page)
  assert.deepEqual([await page.evaluate(GUIDE_TITLE), await page.evaluate(MARKED)], ['More than one transfer', 'More'])
})

await test('on a phone the guide docks to the edge away from the control it marks', options, async (t) => {
  const page = await mainWindow(t, 'pending', true)
  // Balances is in the tab strip at the bottom, so the card sits at the top.
  assert.equal(await page.evaluate('document.querySelector(".guide").dataset.dock'), 'top')
})

// ---- help buttons ----

const TIP = 'document.querySelector(".tip")?.textContent'
async function transferScreen(t: TestContext, world: World = standardWorld()): Promise<Page> {
  const page = await pageFor(t, world)
  await page.open(await setUpApp({ lastChain: 'arb' }))
  await unlock(page)
  await page.click('.sheetlist button', 'Transfer')
  await page.waitFor('document.querySelector("#f-recipient")')
  return page
}
const helpFor = (about: string) => `button.help[aria-label="Help: ${about}"]`

await test('a help button shows its explanation when clicked or tapped', options, async (t) => {
  const page = await transferScreen(t)
  await page.click(helpFor('the recipient'))
  assert.match(String(await page.evaluate(TIP)), /^Leave this empty to receive at this wallet’s own address/)
})

await test('an open explanation says so on its button, for screen readers', options, async (t) => {
  const page = await transferScreen(t)
  await page.click(helpFor('the recipient'))
  assert.equal(await page.evaluate(`document.querySelector(${JSON.stringify(helpFor('the recipient'))}).getAttribute("aria-expanded")`), 'true')
})

await test('the same button again closes the explanation', options, async (t) => {
  const page = await transferScreen(t)
  await page.click(helpFor('the recipient'))
  await page.click(helpFor('the recipient'))
  assert.equal(await page.has('.tip'), false)
})

await test('Escape closes the explanation', options, async (t) => {
  const page = await transferScreen(t)
  await page.click(helpFor('the recipient'))
  await page.evaluate('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))')
  assert.equal(await page.has('.tip'), false)
})

await test('a tap anywhere else closes the explanation', options, async (t) => {
  const page = await transferScreen(t)
  await page.click(helpFor('the recipient'))
  await page.evaluate('document.querySelector(".sheet-title").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))')
  assert.equal(await page.has('.tip'), false)
})

await test('opening another explanation closes the one that was open', options, async (t) => {
  const page = await transferScreen(t)
  await page.click(helpFor('the recipient'))
  await page.click(helpFor('the amount to send'))
  assert.equal(await page.evaluate('document.querySelectorAll(".tip").length'), 1)
})

await test('a help button in a form row does not move the cursor into its field', options, async (t) => {
  const page = await transferScreen(t)
  await page.evaluate('document.activeElement.blur()')
  await page.click(helpFor('the recipient'))
  assert.notEqual(await page.evaluate('document.activeElement?.id'), 'f-recipient')
})

await test('the explanation stays inside the window, also on a phone', options, async (t) => {
  const page = await pageFor(t)
  await page.phone()
  await page.open(await setUpApp({ lastChain: 'arb' }))
  await unlock(page)
  await page.click('.sheetlist button', 'Transfer')
  await page.waitFor('document.querySelector("#f-recipient")')
  await page.click(helpFor('the recipient'))
  const inside = await page.evaluate('(() => { const r = document.querySelector(".tip").getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight })()')
  assert.equal(inside, true)
})

await test('the help next to the route count explains each column of the route table', options, async (t) => {
  const page = await transferScreen(t, standardWorld({ balances: { [ME]: { [`arb:${TOKENS.usdcArb.address}`]: '1000000000' } } }))
  await page.fill('#f-fromSymbol', 'USDC')
  await page.fill('#f-amount', '100')
  await page.evaluate('document.querySelector("#f-amount").form.requestSubmit()')
  await page.waitFor('document.querySelectorAll("input[name=route]").length > 0')
  await page.click(helpFor('the columns of the route table'))
  assert.deepEqual(await page.evaluate('[...document.querySelectorAll(".tip dt")].map((dt) => dt.textContent)'), ['Via', 'You receive', 'At worst', 'Gas + fees', 'Net value', 'Time'])
})

await test('Settings explains slippage where it is set', options, async (t) => {
  const page = await mainWindow(t)
  await page.click('.sheetlist button', 'Settings')
  await page.waitFor('document.querySelector("#s-slippage")')
  await page.click(helpFor('slippage'))
  assert.match(String(await page.evaluate(TIP)), /^How far the price may move against you/)
})

await test('Bridge wallet explains that "Receive as" turns everything into one token', options, async (t) => {
  const page = await mainWindow(t)
  await page.click('.sheetlist button', 'Bridge wallet')
  await page.waitFor('document.querySelector("#sw-target")')
  await page.click(helpFor('the token to receive'))
  assert.match(String(await page.evaluate(TIP)), /everything you tick is converted into that one token there\.$/)
})

// ---- swapping on one chain ----

const ZERO = '0x0000000000000000000000000000000000000000'
const oneChain = () =>
  standardWorld({
    balances: { [ME]: { [`arb:${TOKENS.usdcArb.address}`]: '1000000000', [`arb:${ZERO}`]: '10000000000000000' } },
    routes: [{ from: 'USDC@arb', to: 'ETH@arb', tool: '1inch', rate: 0.000333, gasUsd: 0.02, seconds: 5 }],
  })
async function sameChainForm(t: TestContext, toToken: string): Promise<Page> {
  const page = await transferScreen(t, oneChain())
  await page.evaluate('(() => { const to = document.querySelector("#f-toChain"); to.value = "arb"; to.dispatchEvent(new Event("change", { bubbles: true })) })()')
  await page.fill('#f-fromSymbol', 'USDC')
  await page.fill('#f-toSymbol', toToken)
  await page.fill('#f-amount', '100')
  await page.evaluate('document.querySelector("#f-amount").form.requestSubmit()')
  return page
}

await test('the same chain on both sides with another token offers a swap on that chain', options, async (t) => {
  const page = await sameChainForm(t, 'ETH')
  await page.waitFor('document.querySelectorAll("input[name=route]").length > 0')
  assert.match(await page.text('.route-detail'), /100 USDC on Arbitrum\s+0\.0333 ETH on Arbitrum/)
})

await test('a swap on one chain runs to its end after the one confirmation, and what arrives is on that chain', options, async (t) => {
  const page = await sameChainForm(t, 'ETH')
  await page.waitFor('document.querySelectorAll("input[name=route]").length > 0')
  await page.click('button', 'Review and send')
  await page.waitFor('document.querySelector("dialog[open]")', 45_000)
  await page.click('dialog[open] button', 'Send now')
  await page.waitFor('document.querySelector(".job-result .banner")', 30_000)
  assert.equal(await page.text('.job-result'), 'Done. Received 0.0333 ETH at 0x9858Ef…aEda94.')
})

await test('the same token on the same chain on both sides is refused in plain words, before any route is asked for', options, async (t) => {
  const page = await sameChainForm(t, '')
  await page.waitFor('document.querySelector(".transfer-form .form-error").textContent !== ""')
  assert.equal(await page.text('.transfer-form .form-error'), 'Both sides are USDC on Arbitrum. Choose another token under To, or another chain.')
  assert.equal(page.log.some((l) => l.kind === 'request' && l.url.includes('/advanced/routes')), false)
})

// ---- token lists ----

await test('a token list whose tokens arrive after its field was left stays closed', options, async (t) => {
  const page = await pageFor(t)
  await page.open(await setUpApp({ lastChain: 'arb' }))
  await unlock(page)
  const answer = page.hold((url) => url.includes('li.quest/v1/tokens'))
  await page.click('.sheetlist button', 'Transfer')
  await page.waitFor('document.querySelector("#f-toSymbol")')
  // Into the token field while its list is still loading, and on to the next field.
  await page.evaluate('document.querySelector("#f-toSymbol").focus(); document.querySelector("#f-recipient").focus()')
  answer()
  // The list is ready once the field takes a typed symbol's list; then two frames for anything late to draw.
  await page.waitFor('performance.getEntriesByType("resource").filter((e) => e.name.includes("/v1/tokens") && e.responseEnd > 0).length >= 2')
  await page.evaluate('new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))')
  assert.equal(await page.evaluate('[...document.querySelectorAll(".combo-list")].every((list) => list.hidden)'), true)
})

await b.close()
