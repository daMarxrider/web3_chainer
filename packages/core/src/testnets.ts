import type { Chain } from './types.ts'

/** Key of the test network standing in for each main network in test mode. */
const TESTNET_OF = new Map([
  ['eth', 'eths'],
  ['opt', 'opst'],
  ['arb', 'arbs'],
  ['bas', 'bast'],
  ['btc', 'btct'],
  ['sol', 'sold'],
])

/** The test network of a main network, if there is one in the list. */
export const testnetOf = (chain: Pick<Chain, 'key'>, chains: Chain[]): Chain | undefined => chains.find((c) => c.key === TESTNET_OF.get(chain.key))
