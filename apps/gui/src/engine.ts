import {
  checkLegsConnect,
  loadTokenList,
  TokenIndex,
  appChains,
  bitcoinAdapter,
  cctpProvider,
  raydiumProvider,
  directSwapProviders,
  chainAddress,
  evmAdapter,
  findChain,
  findPipelineRoutes,
  gasReserve,
  lifiProvider,
  lifiToken,
  lifiTokens,
  loadKeystore,
  loadSettings,
  mayaProvider,
  TransitPool,
  addAddress,
  assertOwnStops,
  carryOut,
  checkTransferLimit,
  chooseSaved,
  isRunning,
  estimateGasUsd,
  persistTransit,
  confirmedStops,
  planGasTopUp,
  planSweepGas,
  sameStop,
  spentOnGas,
  sizeGasTransfer,
  stopOverUsd,
  stopOvers,
  transitAllowed,
  type StopOver,
  type StopTopUp,
  listPipelines,
  listRoutes,
  listSchedules,
  loadRoute,
  geoKeys,
  newPipeline,
  parseUnits,
  pipelineFromRoute,
  isWanted,
  pickHoldings,
  planSweep,
  sweepTarget,
  removeAddress,
  removeRoute,
  removeSchedule,
  resolveRecipient,
  savedToken,
  saveRoute,
  saveSchedule,
  isGasCoin,
  isNative,
  knownUsd,
  lessGas,
  type SavedRoute,
  type SavedSweep,
  type SavedTransfer,
  type Schedule,
  type ScheduleRunner,
  type SweepItem,
  type SweepPlan,
  type PipelineLeg,
  runPipeline,
  changeSettings,
  solanaAdapter,
  testnetOf,
  thorchainProvider,
  unlock,
  type AccountRecord,
  type BridgeProvider,
  type Chain,
  type ChainAdapter,
  type PipelineRecord,
  type Route,
  type Settings,
  type Signer,
  type Store,
  type Token,
  addressSlot,
  defaultSettings,
} from '@chainer/core'
import { invoke } from '@tauri-apps/api/core'
import { localStore, moveWebviewData, tauriStore } from './storage.ts'

/** Liquid tokens tried as stop-overs when two chains have no direct connection. */
const HUBS: [chain: string, token: string][] = [
  ['eth', 'USDC'],
  ['eth', 'ETH'],
  ['arb', 'USDC'],
  ['arb', 'ETH'],
  ['bas', 'USDC'],
  ['bas', 'ETH'],
  ['sol', 'USDC'],
  ['sol', 'SOL'],
  ['btc', 'BTC'],
]

/**
 * Network requests. In the browser this is fetch; in the Tauri shell it is the HTTP plugin,
 * because the webview does not let the app call other origins directly.
 */
type TauriFetch = typeof fetch
let tauriFetch: Promise<TauriFetch> | undefined
const inTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
const platformFetch: typeof fetch = inTauri ? async (input, init) => (await (tauriFetch ??= import('@tauri-apps/plugin-http').then((m) => m.fetch as TauriFetch)))(input, init) : (input, init) => fetch(input, init)

/** Network requests with a 30 second timeout, for the app's own checks outside the core (the update check). */
export const withTimeout: typeof fetch = (input, init) => platformFetch(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(30_000) })

export interface Session {
  walletName: string
  signer: Signer
  account: AccountRecord
  /** Kept in memory while unlocked: transit wallets are stored encrypted under it and unlocked with it. */
  password: string
}

/** The extra transfers around a main route: gas for its stop-over chains (before) and for the recipient (after). */
export interface GasPlan {
  stops: StopTopUp[]
  topUp?: Route
  /** Why no top-up was planned, when it was wanted but not possible or not needed. */
  topUpNote?: string
}

/** A run with the gas transfers around it, at its end. */
export type FinishedRun = PipelineRecord & {
  /** Why the gas top-up for the recipient stopped. */
  topUpStopped?: string
}

type RunEvent = (record: PipelineRecord, legIndex: number, message: string) => void

class Engine {
  /** Files in the data folder in the desktop app, local storage in the browser build. */
  readonly store: Store = inTauri ? tauriStore(invoke) : localStore()
  settings: Settings = defaultSettings
  /** True runs everything on test networks with test funds. */
  testMode = false
  session?: Session
  private chainList?: Promise<Chain[]>
  /** The transit wallets each found route passes through; stored when the route runs. Kept per route, so a later search cannot lose them. */
  private readonly pools = new WeakMap<Route, TransitPool>()
  private jobs = 0

  /** True while a transfer, sweep or schedule is being carried out in this window. */
  get busy(): boolean {
    return this.jobs > 0
  }
  /** Counts `work` as a running job until it ends. */
  async asJob<T>(work: () => Promise<T>): Promise<T> {
    this.jobs++
    try {
      return await work()
    } finally {
      this.jobs--
    }
  }

  /**
   * Switches between real and test networks. Refused while a job runs: its remaining transfers would be
   * filed under the other mode, where nobody looks for them.
   */
  setTestMode(on: boolean): void {
    if (on !== this.testMode && this.busy) throw new Error('A transfer is still running. Switch networks once it has finished.')
    this.testMode = on
  }

  /** Journal and runs of test mode are kept apart from real ones. */
  get runStore(): Store {
    if (!this.testMode) return this.store
    const s = this.store
    return { settleMs: s.settleMs, get: (k) => s.get(`testnet/${k}`), set: (k, v) => s.set(`testnet/${k}`, v), keys: async (p) => (await s.keys(`testnet/${p}`)).map((k) => k.slice('testnet/'.length)) }
  }

  /**
   * In the desktop app, moves wallet, settings and journal left in the webview's local storage by
   * earlier versions into the data folder. Returns the keys kept as backups because the folder
   * already held a different file. Runs before anything else reads the store.
   */
  async moveWebviewData(): Promise<string[]> {
    return inTauri ? moveWebviewData(localStore(), this.store) : []
  }

  /** Reads the saved settings; also before every transfer, as the command line may have changed them since. */
  async load(): Promise<void> {
    this.settings = await loadSettings(this.store)
  }
  async changeSettings(change: (saved: Settings) => Settings): Promise<void> {
    this.settings = await changeSettings(this.store, change)
  }

  async accounts(): Promise<AccountRecord[]> {
    return (await loadKeystore(this.store)).accounts
  }

  async unlock(walletName: string | undefined, password: string): Promise<Session> {
    const accounts = await this.accounts()
    const account = walletName ? accounts.find((a) => a.name === walletName) : accounts[0]
    if (!account) throw new Error('No wallet found')
    const signer = await unlock(this.store, account.name, password)
    this.session = { walletName: account.name, signer, account, password }
    return this.session
  }
  lock(): void {
    this.session = undefined
  }

  chains(): Promise<Chain[]> {
    return (this.chainList ??= appChains(withTimeout, this.settings.rpc))
  }

  /** Finds a chain by key, id or name; in test mode a main network becomes its test network. */
  async resolveChain(query: string): Promise<Chain> {
    const chains = await this.chains()
    const chain = findChain(chains, query)
    if (!this.testMode || chain.testnet) return chain
    const test = testnetOf(chain, chains)
    if (!test) throw new Error(`${chain.name} has no test network here, so it cannot be tested with test funds`)
    return test
  }

  /** Chains shown in pickers: main networks, or test networks in test mode. */
  async pickerChains(): Promise<Chain[]> {
    return (await this.chains()).filter((c) => c.testnet === this.testMode).sort((a, b) => a.name.localeCompare(b.name))
  }

  adapterFor(chain: Chain): ChainAdapter {
    const o = { fetch: withTimeout, rpcUrl: this.settings.rpc[chain.key], blockcypher: this.settings.blockcypher }
    return chain.family === 'solana' ? solanaAdapter(chain, o) : chain.family === 'bitcoin' ? bitcoinAdapter(chain, o) : evmAdapter(chain, o)
  }

  /** The wallet's address on a chain. */
  ownAddress(chain: Chain): string {
    const s = this.requireSession()
    const address = s.account.addresses[addressSlot(chain)]
    if (!address) throw new Error(`Wallet "${s.walletName}" has no address on ${chain.name}`)
    return address
  }

  requireSession(): Session {
    if (!this.session) throw new Error('The wallet is locked')
    return this.session
  }

  async providers(): Promise<BridgeProvider[]> {
    const chains = await this.chains()
    const all = [lifiProvider(withTimeout, chains, this.settings), cctpProvider(withTimeout, chains), ...directSwapProviders(withTimeout, chains, this.settings), thorchainProvider(withTimeout, chains), mayaProvider(withTimeout, chains), raydiumProvider(withTimeout, chains, this.settings)]
    return all.filter((p) => !this.settings.disabledProviders.includes(p.name))
  }

  private tokenIndexLoad?: Promise<TokenIndex>
  /** The curated token list (cached for a day), for telling known tokens from look-alikes. Without it, only LI.FI's screening is used. */
  tokenIndex(): Promise<TokenIndex> {
    return (this.tokenIndexLoad ??= loadTokenList(withTimeout, this.store).then(({ list, problem }) => {
      // A failed download is tried again on the next use instead of being kept for the session.
      if (problem) this.tokenIndexLoad = undefined
      return new TokenIndex(list, problem)
    }))
  }
  tokens(chain: Chain): Promise<Token[]> {
    return lifiTokens(withTimeout, chain)
  }
  token(chain: Chain, symbolOrAddress: string): Promise<Token> {
    return lifiToken(withTimeout, chain, symbolOrAddress)
  }

  async balances(chain: Chain): Promise<{ token: Token; balance: bigint; usd?: number }[]> {
    const tokens = await this.tokens(chain)
    const address = this.ownAddress(chain)
    const balances = await this.adapterFor(chain).getBalances(address, tokens)
    return tokens
      .map((token, i) => ({ token, balance: balances[i]!, usd: knownUsd(token, balances[i]!) }))
      .filter((h) => h.balance > 0n)
      .sort((a, b) => (b.usd ?? 0) - (a.usd ?? 0))
  }

  private async hubs(): Promise<Token[]> {
    const found = await Promise.allSettled(
      HUBS.map(async ([chainKey, symbol]) => {
        const chain = await this.resolveChain(chainKey)
        return lifiToken(withTimeout, chain, symbol)
      }),
    )
    return found.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []))
  }

  /** Ranked routes for a transfer, direct or through other chains. */
  async findRoutes(from: Token, to: Token, amount: bigint, toAddress: string): Promise<{ routes: Route[]; errors: string[] }> {
    const session = this.requireSession()
    const chains = await this.chains()
    const fromChain = chains.find((c) => c.key === from.chainKey)!
    const fromAddress = this.ownAddress(fromChain)
    const providers = await this.providers()
    // A wallet with no address on a stop-over chain (a single private key) gets a transit wallet for it.
    const pool = new TransitPool(await this.accounts())
    const addressOn = (chainKey: string) => {
      const chain = chains.find((c) => c.key === chainKey)!
      return session.account.addresses[addressSlot(chain)] ?? pool.addressOn(chain)
    }
    const found = await findPipelineRoutes({ from, to, amount, fromAddress, toAddress, slippage: this.settings.slippage }, providers, this.settings, {
      prefer: this.settings.prefer,
      hubs: () => this.hubs(),
      maxHops: this.settings.maxHops,
      addressOn,
    })
    const routes = found.routes.filter((r) => transitAllowed(r, pool, this.settings.gasTopUp.mode !== 'off'))
    if (routes.length === 0 && found.routes.length > 0) throw new Error("The only routes stop on a chain where this wallet has no address, with a token other than that chain's own coin. Import a seed phrase wallet, or choose another route.")
    for (const r of routes) this.pools.set(r, pool)
    return { routes, errors: found.errors }
  }

  /**
   * Routes for the whole balance, with the amount they are for. Of the coin that pays for gas less than the
   * balance goes, so the routes are searched again for what the run will send.
   */
  async findRoutesForAll(from: Token, to: Token, balance: bigint, toAddress: string): Promise<{ routes: Route[]; errors: string[]; amount: bigint }> {
    const found = await this.findRoutes(from, to, balance, toAddress)
    const chain = (await this.chains()).find((c) => c.key === from.chainKey)!
    if (!found.routes[0] || !isGasCoin(from, chain)) return { ...found, amount: balance }
    const amount = await lessGas(found.routes[0].legs[0]!, this.adapterFor(chain), balance)
    return { ...(await this.findRoutes(from, to, amount, toAddress)), amount }
  }

  // ---- gas: for stop-over chains and for the recipient ----

  /** The stop-over chains of a route that hold none of their own coin right now. */
  private async stopsWithoutGas(route: Route): Promise<{ stop: StopOver; chain: Chain; native: Token }[]> {
    const chains = await this.chains()
    const found: { stop: StopOver; chain: Chain; native: Token }[] = []
    for (const stop of stopOvers(route, chains)) {
      const chain = chains.find((c) => c.key === stop.chainKey)!
      const native = await lifiToken(withTimeout, chain, chain.nativeSymbol)
      const [have] = await this.adapterFor(chain).getBalances(stop.address, [native])
      if (have === 0n) found.push({ stop, chain, native })
    }
    return found
  }

  /** The user's limit per transfer in USD; it is for real money, so test mode has none. */
  private transferLimit(): number | null {
    return this.testMode ? null : this.settings.maxUsdPerTransfer
  }

  /**
   * Gas for the chains a route stops on. A stop-over holding a token other than the chain's coin
   * needs some of that coin to pay for the next leg, so a small transfer from the source wallet goes
   * there first, sized from the next leg's own quoted cost (times the multiplier, or the fixed value).
   */
  private async stopOverTopUps(route: Route, sourceBalance: bigint, mainAmount: bigint, covered: StopOver[]): Promise<StopTopUp[]> {
    const setting = this.settings.gasTopUp
    if (setting.mode === 'off') return []
    const first = route.legs[0]!.request
    const found: StopTopUp[] = []
    let spent = mainAmount
    for (const { stop, chain, native } of await this.stopsWithoutGas(route)) {
      if (covered.some((c) => sameStop(c, stop))) continue
      const estimated = stop.nextCostUsd > 0 || setting.mode !== 'multiplier' ? undefined : await estimateGasUsd(chain, withTimeout)
      const { usd, why } = stopOverUsd(setting, stop, estimated)
      if (!usd) throw new Error(`Cannot send gas ahead to ${chain.name}: ${why ?? 'no amount'}`)
      const price = first.from.priceUsd
      if (!price) throw new Error(`Cannot send gas ahead to ${chain.name}: the price of ${first.from.symbol} is unknown`)
      const amount = BigInt(Math.ceil((usd / price) * 10 ** first.from.decimals))
      if (spent + amount > sourceBalance) throw new Error(`The wallet cannot pay the gas for ${chain.name} (about ${usd.toFixed(2)} USD) on top of the transfer; send a smaller amount, or turn the gas top-up off in Settings`)
      // The transfer to the stop-over address has to be one leg, or it would need stop-overs of its own.
      const quote = async (a: bigint) => (await this.findRoutes(first.from, native, a, stop.address)).routes.filter((r) => r.legs.length === 1)
      // Without enough gas there the main transfer would be stuck on the way, so it is not started then.
      const sized = await sizeGasTransfer({ source: first.from, native, usd, spendable: sourceBalance - spent, limitUsd: this.transferLimit(), quote }).catch((err: unknown) => ({ route: undefined, why: (err as Error).message }))
      if (sized.why) throw new Error(`Cannot send gas ahead to ${chain.name}: ${sized.why}. Turn the gas top-up off in Settings or get some ${chain.nativeSymbol} there first.`)
      if (!sized.route) throw new Error(`No direct route to send gas ahead to ${chain.name}; turn the gas top-up off in Settings or use a seed phrase wallet`)
      const sent = sized.route.legs[0]!.request.amount
      spent += sent
      found.push({ stop, route: sized.route, usd: (Number(sent) / 10 ** first.from.decimals) * price })
    }
    return found
  }

  /** The extra transfer that gives a recipient with no gas some of the destination coin, if the setting asks for one. */
  private async recipientTopUp(route: Route, mainAmount: bigint, sourceBalance: bigint): Promise<{ route?: Route; note?: string }> {
    const setting = this.settings.gasTopUp
    if (setting.mode === 'off') return {}
    const chains = await this.chains()
    const first = route.legs[0]!.request
    const last = route.legs.at(-1)!.request
    const toChain = chains.find((c) => c.key === last.to.chainKey)!
    const destNative = await lifiToken(withTimeout, toChain, toChain.nativeSymbol)
    const [have] = await this.adapterFor(toChain).getBalances(last.toAddress, [destNative])
    const estimatedGas = setting.mode === 'multiplier' ? await estimateGasUsd(toChain, withTimeout) : undefined
    const { topUp, why } = planGasTopUp(setting, { source: first.from, destination: last.to, destNative, destNativeBalance: have!, mainAmount, sourceBalance, estimatedGas })
    if (!topUp) return { note: why }
    try {
      const quote = async (amount: bigint) => (await this.findRoutes(first.from, destNative, amount, last.toAddress)).routes
      const { route: found, why: tooMuch } = await sizeGasTransfer({ source: first.from, native: destNative, usd: topUp.usd, spendable: sourceBalance - mainAmount, mainAmount, limitUsd: this.transferLimit(), quote })
      return { route: found, note: found ? undefined : (tooMuch ?? 'no route for it') }
    } catch (err) {
      return { note: `no route for it (${(err as Error).message})` }
    }
  }

  /**
   * Everything extra that a route needs: gas for its stop-over chains, less those in `covered`, and
   * optionally a top-up for the recipient.
   */
  async planGas(route: Route, mainAmount: bigint, sourceBalance: bigint, options: { recipientTopUp?: boolean; covered?: StopOver[] } = { recipientTopUp: true }): Promise<GasPlan> {
    const stops = await this.stopOverTopUps(route, sourceBalance, mainAmount, options.covered ?? [])
    if (!options.recipientTopUp) return { stops }
    const top = await this.recipientTopUp(route, mainAmount, sourceBalance - spentOnGas(stops))
    return { stops, topUp: top.route, topUpNote: top.note }
  }

  /** Every route the plan may use, for the location confirmation. */
  gasRoutes(plan: GasPlan): Route[] {
    return [...plan.stops.map((t) => t.route), ...(plan.topUp ? [plan.topUp] : [])]
  }

  /** Runs that were started, have not finished and are not running now (the app was closed, crashed or a leg failed). */
  async unfinished(): Promise<PipelineRecord[]> {
    const runs = (await listPipelines(this.runStore)).filter((r) => r.state !== 'done' && r.wallet === this.session?.walletName).reverse()
    const running = await this.runningNow(runs)
    return runs.filter((r) => !running.has(r.id))
  }

  /** Ids of the runs being carried out right now, here or in another window or the command line. */
  async runningNow(runs: PipelineRecord[]): Promise<Set<string>> {
    const store = this.runStore
    const open = runs.filter((r) => r.state !== 'done')
    const flags = await Promise.all(open.map((r) => isRunning(store, r)))
    return new Set(open.filter((_, i) => flags[i]).map((r) => r.id))
  }

  /** Checks the wallet matches the run, then runs it; used by new runs and resumed ones. */
  private async execute(record: PipelineRecord, onEvent: (record: PipelineRecord, legIndex: number, message: string) => void): Promise<PipelineRecord> {
    const session = this.requireSession()
    await this.load()
    const chains = await this.chains()
    // Legs that start on a stop-over chain are signed by that chain's transit wallet.
    const others = new Map<string, Signer>()
    for (const name of new Set(record.legs.flatMap((l) => (l.wallet ? [l.wallet] : [])))) others.set(name, await unlock(this.store, name, session.password))
    for (const leg of record.legs) {
      const chain = chains.find((c) => c.key === leg.from.chainKey)
      if (chain && chain.testnet !== this.testMode) throw new Error(`This transfer is for ${chain.testnet ? 'test' : 'real'} networks and the app is set to ${this.testMode ? 'test' : 'real'} networks; nothing was sent`)
      const legSigner = leg.wallet ? others.get(leg.wallet)! : session.signer
      if (chain && chainAddress(legSigner, chain) !== (leg.fromAddress ?? record.fromAddress)) throw new Error('The wallet no longer matches the address this run was created for')
    }
    await assertOwnStops(this.store, record.legs.slice(0, -1).map((l) => l.toAddress))
    return runPipeline(record, {
      store: this.runStore,
      // The limit is for real money.
      settings: this.testMode ? { ...this.settings, maxUsdPerTransfer: null } : this.settings,
      signer: session.signer,
      signerFor: (name) => others.get(name)!,
      providers: await this.providers(),
      adapterFor: (key) => this.adapterFor(chains.find((c) => c.key === key)!),
      onEvent,
    })
  }

  /** Continues a run from where its journal says it stopped. */
  async resume(record: PipelineRecord, onEvent: (record: PipelineRecord, legIndex: number, message: string) => void): Promise<PipelineRecord> {
    record.state = 'running'
    return this.execute(record, onEvent)
  }

  /** Stores the transit wallets a route passes through and returns which wallet signs from which address. */
  private async saveTransit(route: Route): Promise<((address: string) => string | undefined) | undefined> {
    const { password } = this.requireSession()
    const pool = this.pools.get(route)
    return pool && persistTransit(this.store, pool, route, () => Promise.resolve(password))
  }

  /** Starts the chosen route as a run and reports every step; resolves with the finished record. */
  async run(route: Route, geoAccepted: string[], onEvent: RunEvent, options: { wholeBalance?: boolean } = {}): Promise<PipelineRecord> {
    const session = this.requireSession()
    // Transit wallets the route passes through are stored (encrypted) before anything is sent to them.
    const walletOf = await this.saveTransit(route)
    const record = pipelineFromRoute(route, session.walletName, geoAccepted, walletOf)
    if (options.wholeBalance) record.legs[0]!.amount = 'all'
    return this.execute(record, onEvent)
  }

  /** The gas transfers of a plan are only allowed to use restricted services the user confirmed. */
  private checkGeo(plan: GasPlan, accepted: string[]): void {
    if (this.testMode) return
    const needed = [...new Set(this.gasRoutes(plan).flatMap((r) => geoKeys(r.legs)))]
    const missing = needed.filter((k) => !accepted.includes(k))
    if (missing.length) throw new Error(`The gas transfers would use a restricted service that was not confirmed (${missing.join(', ')}); nothing was sent`)
  }

  /** Runs the plan's gas transfers first; the main route never starts if one of them fails. */
  private async runStops(plan: GasPlan, geo: string[], onEvent: RunEvent): Promise<void> {
    this.checkGeo(plan, geo)
    await assertOwnStops(this.store, plan.stops.map((t) => t.stop.address))
    for (const t of plan.stops) {
      const done = await this.run(t.route, geo, (r, i, m) => onEvent(r, i, `Gas for ${t.stop.chainKey}: ${m}`))
      if (done.state !== 'done') throw new Error(`The gas for ${t.stop.chainKey} did not arrive, so the main transfer was not started`)
    }
  }

  /**
   * The recipient's gas top-up runs after the main transfer and never undoes or hides it.
   * Returns why it stopped, or undefined when it arrived or none was planned.
   */
  private async runTopUp(plan: GasPlan, geo: string[], onEvent: RunEvent, main: PipelineRecord): Promise<string | undefined> {
    if (!plan.topUp || main.state !== 'done') return
    try {
      const done = await this.run(plan.topUp, geo, (r, i, m) => onEvent(r, i, `Gas top-up: ${m}`))
      return done.legs.find((l) => l.state === 'failed')?.error
    } catch (err) {
      onEvent(main, main.legs.length - 1, `The gas top-up stopped: ${(err as Error).message}`)
      return (err as Error).message
    }
  }

  /** Runs a route together with the gas transfers planned for it (see planGas). */
  async runWithGas(route: Route, geoAccepted: string[], onEvent: RunEvent, plan: GasPlan, options: { wholeBalance?: boolean } = {}): Promise<FinishedRun> {
    await this.load()
    // Checked again right before signing; here so that no gas is sent ahead for a transfer that is refused then.
    const first = route.legs[0]!
    if (!this.testMode) checkTransferLimit(this.settings, first.request.from, first.request.amount, first.toAmountUsd)
    // The stop-over wallets belong to this route: they are stored before gas is sent to them.
    await this.saveTransit(route)
    await this.runStops(plan, geoAccepted, onEvent)
    const main = await this.run(route, geoAccepted, onEvent, options)
    return { ...main, topUpStopped: await this.runTopUp(plan, geoAccepted, onEvent, main) }
  }

  /**
   * Like runWithGas, but the stop-over gas is worked out now, at run time (schedules): the wallet balance is read here, and the recipient top-up is left out. Never starts when the gas cannot be arranged.
   */
  async runAuto(route: Route, geoAccepted: string[], onEvent: RunEvent, options: { wholeBalance?: boolean } = {}): Promise<PipelineRecord> {
    const { amount } = route.legs[0]!.request
    // When everything goes, nothing is left for an extra transfer.
    const plan = await this.planGas(route, amount, options.wholeBalance ? amount : await this.sourceBalance(route), { recipientTopUp: false })
    return this.runWithGas(route, geoAccepted, onEvent, plan, options)
  }

  /** What the sending address holds of the token a route sends. */
  private async sourceBalance(route: Route): Promise<bigint> {
    const first = route.legs[0]!.request
    const chain = (await this.chains()).find((c) => c.key === first.from.chainKey)!
    return (await this.adapterFor(chain).getBalances(first.fromAddress, [first.from]))[0]!
  }

  /** Plans the gas every transfer of a sweep sends ahead, for the confirmation (see planSweepGas in the core). */
  async planSweepGas(plan: SweepPlan): Promise<SweepPlan> {
    return planSweepGas(plan, async ({ route }, covered) => {
      if (stopOvers(route, await this.chains()).length === 0) return []
      return (await this.planGas(route, route.legs[0]!.request.amount, await this.sourceBalance(route), { covered })).stops
    })
  }

  /** Runs one transfer of a confirmed sweep with the gas transfers that were confirmed for it, and no others. */
  async runSweepItem(item: SweepItem, geoAccepted: string[], onEvent: RunEvent): Promise<PipelineRecord> {
    const { route, gas = [] } = item
    const { from, amount } = route.legs[0]!.request
    const off = this.settings.gasTopUp.mode === 'off' && gas.length === 0
    const stops = off ? [] : confirmedStops(gas, (await this.stopsWithoutGas(route)).map((x) => x.stop))
    // Transfers before this one may have used some of the same coin; no gas is sent ahead for one that cannot follow.
    if (stops.length > 0 && amount + spentOnGas(stops) > (await this.sourceBalance(route))) throw new Error(`The wallet no longer holds enough ${from.symbol} for this transfer and the gas it sends ahead; nothing was sent`)
    return this.runWithGas(route, geoAccepted, onEvent, { stops })
  }

  /** Runs a hand-written list of legs; each leg takes the best route when it starts. */
  async runPlan(legs: Omit<PipelineLeg, 'state'>[], geoAccepted: string[], onEvent: RunEvent, plan?: GasPlan): Promise<FinishedRun> {
    const session = this.requireSession()
    checkLegsConnect(legs)
    const { from, amount } = legs[0]!
    await this.load()
    if (plan?.stops.length && !this.testMode && amount !== 'all') checkTransferLimit(this.settings, from, BigInt(amount))
    if (plan) await this.runStops(plan, geoAccepted, onEvent)
    const record = newPipeline(session.walletName, legs[0]!.fromAddress!, legs, geoAccepted)
    const main = await this.execute(record, onEvent)
    return plan ? { ...main, topUpStopped: await this.runTopUp(plan, geoAccepted, onEvent, main) } : main
  }

  /** Gas for a hand-written plan: stop-overs and the last chain, sized from the node's estimate because the legs are not quoted yet. Needs a fixed first amount. */
  async planGasForLegs(legs: Omit<PipelineLeg, 'state'>[]): Promise<GasPlan> {
    const first = legs[0]!
    if (first.amount === 'all' || legs.length < 1) return { stops: [] }
    const chains = await this.chains()
    const fromChain = chains.find((c) => c.key === first.from.chainKey)!
    const [balance] = await this.adapterFor(fromChain).getBalances(first.fromAddress!, [first.from])
    const pseudo = {
      legs: legs.map((l) => ({
        request: { from: l.from, to: l.to, amount: l.amount === 'all' ? 0n : BigInt(l.amount), fromAddress: l.fromAddress!, toAddress: l.toAddress, slippage: this.settings.slippage },
        costUsd: 0,
      })),
    } as unknown as Route
    return this.planGas(pseudo, BigInt(first.amount), balance!, { recipientTopUp: true })
  }

  // ---- tokens and addresses by name ----

  /** The recipient for a destination chain: the wallet's own address, or an address book label or address. */
  async recipientOn(chain: Chain, typed?: string): Promise<string> {
    await this.load()
    const own = this.ownAddress(chain)
    const to = typed?.trim() ? resolveRecipient(this.settings, typed.trim(), chain.key) : own
    if (!this.adapterFor(chain).validateAddress(to)) throw new Error(`"${to}" is not a valid address on ${chain.name}`)
    return to
  }

  async addressBook(): Promise<Settings['addressBook']> {
    return this.settings.addressBook
  }
  async addAddress(label: string, chainKey: string, address: string): Promise<void> {
    const chain = (await this.chains()).find((c) => c.key === chainKey)!
    await this.changeSettings((saved) => addAddress(saved, { label, chainKey, address }, (a) => this.adapterFor(chain).validateAddress(a)))
  }
  async removeAddress(label: string, chainKey?: string): Promise<void> {
    await this.changeSettings((saved) => removeAddress(saved, label, chainKey))
  }

  // ---- history ----

  async history(): Promise<PipelineRecord[]> {
    return (await listPipelines(this.runStore)).reverse()
  }

  // ---- sweep ----

  /** Plans moving the chosen tokens of one chain to another, one transfer per token. `wanted` holds addresses, or symbols where only those are known. */
  async planSweep(fromChain: Chain, toChain: Chain, wanted: string[] | undefined, targetSymbol: string | undefined, recipient?: string): Promise<{ plan: SweepPlan; toAddress: string }> {
    const toAddress = await this.recipientOn(toChain, recipient)
    const index = await this.tokenIndex()
    // Tokens LI.FI's screening flags (scam airdrops, mostly) are never swept.
    const sourceTokens = (await this.tokens(fromChain)).filter((t) => t.screening !== 'flagged' && isWanted(t, wanted))
    const balances = await this.adapterFor(fromChain).getBalances(this.ownAddress(fromChain), sourceTokens)
    const { holdings, skipped } = pickHoldings(sourceTokens.map((token, i) => ({ token, balance: balances[i]! })), wanted)
    const chosen = targetSymbol ? await lifiToken(withTimeout, toChain, targetSymbol) : undefined
    const target = sweepTarget(await this.tokens(toChain), toChain, index, chosen)
    const plan = await planSweep({
      holdings,
      target,
      // On chains like Arc the gas coin is also a token; it must keep some back like the native coin does.
      isGasCoin: (t) => isGasCoin(t, fromChain),
      keepBack: (q) => gasReserve(q, this.adapterFor(fromChain)),
      findRoute: async (from, to, amount) => {
        const { routes, errors } = await this.findRoutes(from, to, amount, toAddress)
        // Nothing found because sources failed is not the same as no route: the planner shows why.
        if (!routes[0] && errors.length) throw new Error(errors.join('; '))
        return routes[0]
      },
    })
    plan.skipped.push(...skipped)
    return { plan, toAddress }
  }

  // ---- saved routes and schedules ----

  async savedRoutes(): Promise<SavedRoute[]> {
    return listRoutes(this.store)
  }
  async saveRoute(route: SavedRoute): Promise<void> {
    await saveRoute(this.store, route)
  }
  async removeRoute(name: string): Promise<void> {
    await removeRoute(this.store, name)
  }
  async loadRoute(name: string): Promise<SavedRoute> {
    return loadRoute(this.store, name)
  }

  /**
   * Why a saved route must wait for another wallet, or undefined when the open one is right. One saved
   * without a wallet means the first wallet, as on the command line.
   */
  async otherWallet(saved: SavedRoute): Promise<string | undefined> {
    const open = this.requireSession().walletName
    const needed = saved.wallet ?? (await this.accounts())[0]?.name
    return needed === open ? undefined : `it was saved for wallet "${needed}" and "${open}" is open`
  }
  private async requireWalletOf(saved: SavedRoute): Promise<void> {
    const other = await this.otherWallet(saved)
    if (other) throw new Error(`"${saved.name}" cannot run now: ${other}. Nothing was sent. Lock the app and unlock the other wallet first.`)
  }

  /** Plans a saved sweep again. */
  async prepareSavedSweep(saved: SavedSweep) {
    await this.load()
    await this.requireWalletOf(saved)
    const [fromChain, toChain] = await Promise.all([this.resolveChain(saved.fromChain), this.resolveChain(saved.toChain)])
    // On a test network standing in for the saved chain the addresses are others, so the symbols count there.
    const wanted = (fromChain.key === saved.fromChain ? saved.tokenAddresses : undefined) ?? saved.tokens
    const address = toChain.key === saved.toChain ? saved.targetAddress : undefined
    const target = saved.target === undefined ? undefined : (await savedToken(saved.target, address, this.lookupOn(toChain))).address
    return { ...(await this.planSweep(fromChain, toChain, wanted, target, saved.recipient)), fromChain, toChain }
  }

  private lookupOn(chain: Chain) {
    return { find: (x: string) => this.token(chain, x), all: () => this.tokens(chain) }
  }
  /** The chain and token of one side of a saved transfer. */
  private async resolveSaved(spec: string, address: string | undefined): Promise<{ chain: Chain; token: Token }> {
    const [symbol = '', chainKey = ''] = spec.split('@')
    const chain = await this.resolveChain(chainKey)
    return { chain, token: await savedToken(symbol, chain.key === chainKey ? address : undefined, this.lookupOn(chain)) }
  }

  /**
   * Quotes a saved transfer again along its saved path (or the best route if it allows that) and checks its
   * minimum. `spendable` is what the transfer and the gas sent with it can be paid from.
   */
  async prepareSaved(saved: SavedTransfer) {
    await this.load()
    await this.requireWalletOf(saved)
    const [a, b] = await Promise.all([this.resolveSaved(saved.from, saved.fromAddress), this.resolveSaved(saved.to, saved.toAddress)])
    const toAddress = await this.recipientOn(b.chain, saved.recipient)
    const [balance] = await this.adapterFor(a.chain).getBalances(this.ownAddress(a.chain), [a.token])
    const wholeBalance = saved.amount === 'all'
    const wanted = wholeBalance ? balance! : BigInt(saved.amount)
    if (wanted <= 0n || wanted > balance!) throw new Error(`The wallet holds ${balance} (smallest units) of ${a.token.symbol} on ${a.chain.name}, not enough for this saved route`)
    const { routes, errors, amount } = wholeBalance ? await this.findRoutesForAll(a.token, b.token, wanted, toAddress) : { ...(await this.findRoutes(a.token, b.token, wanted, toAddress)), amount: wanted }
    if (routes.length === 0) throw new Error(`No route found${errors.length ? `: ${errors.join('; ')}` : ''}`)
    const choice = chooseSaved(saved, routes)
    return { ...choice, from: a.token, to: b.token, fromChain: a.chain, toChain: b.chain, amount, spendable: wholeBalance ? amount : balance!, toAddress, wholeBalance }
  }

  async schedules(): Promise<Schedule[]> {
    return listSchedules(this.store)
  }
  async saveSchedule(s: Schedule): Promise<void> {
    await saveSchedule(this.store, s)
  }
  /** Runs a schedule if it is due and nobody else is running it. Returns whether it was looked into. */
  async carryOut(id: string, run: ScheduleRunner): Promise<boolean> {
    return this.asJob(() => carryOut(this.store, id, run))
  }
  async removeSchedule(id: string): Promise<void> {
    await removeSchedule(this.store, id)
  }

  /** Parses an amount the way the forms do. */
  parseAmount(text: string, token: Token): bigint {
    if (!/^\d+(\.\d+)?$/.test(text.trim())) throw new Error(`"${text}" is not a valid amount`)
    const v = parseUnits(text.trim(), token.decimals)
    if (v === 0n) throw new Error('The amount must be greater than zero')
    return v
  }
}

export const engine = new Engine()
