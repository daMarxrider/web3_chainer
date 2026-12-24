import type { V2Exchange } from './uniswap-v2.ts'
import type { V3Exchange } from './uniswap-v3.ts'

/**
 * Exchanges built like Uniswap, from each one's own published addresses. Each entry was checked on-chain
 * on 24 Dec 2026: the router (and the quoter) name this factory and wrapped coin, and a quote came close
 * to the market price. Nearly empty ones are left out, except where a chain has nothing else.
 */
export const V3_EXCHANGES: V3Exchange[] = [
  {
    name: 'pancakeswap',
    tool: 'pancakeswap-v3',
    chains: [
      { id: 1, factory: '0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865', quoter: '0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997', router: '0x1b81D678ffb9C0263b24A97847620C99d213eB14', wrapped: { address: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', symbol: 'WETH' }, fees: [100, 500, 2500, 10000], via: [{ address: '0xdAC17F958D2ee523a2206206994597C13D831ec7', symbol: 'USDT' }, { address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', symbol: 'USDC' }], deadlineInSwap: true },
      { id: 56, factory: '0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865', quoter: '0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997', router: '0x1b81D678ffb9C0263b24A97847620C99d213eB14', wrapped: { address: '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c', symbol: 'WBNB' }, fees: [100, 500, 2500, 10000], via: [{ address: '0x55d398326f99059fF775485246999027B3197955', symbol: 'USDT' }, { address: '0x8d0D000Ee44948FC98c9B98A4FA4921476f08B0d', symbol: 'USD1' }], deadlineInSwap: true },
      { id: 42161, factory: '0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865', quoter: '0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997', router: '0x1b81D678ffb9C0263b24A97847620C99d213eB14', wrapped: { address: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1', symbol: 'WETH' }, fees: [100, 500, 2500, 10000], via: [{ address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', symbol: 'USDC' }, { address: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9', symbol: 'USD₮0' }], deadlineInSwap: true },
      { id: 59144, factory: '0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865', quoter: '0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997', router: '0x1b81D678ffb9C0263b24A97847620C99d213eB14', wrapped: { address: '0xe5D7C2a44FfDDf6b295A15c148167daaAf5Cf34f', symbol: 'WETH' }, fees: [100, 500, 2500, 10000], via: [{ address: '0x176211869cA2b568f2A7D4EE941E073a821EE1ff', symbol: 'USDC' }, { address: '0xA219439258ca9da29E9Cc4cE5596924745e12B93', symbol: 'USDT' }], deadlineInSwap: true },
      { id: 8453, factory: '0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865', quoter: '0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997', router: '0x1b81D678ffb9C0263b24A97847620C99d213eB14', wrapped: { address: '0x4200000000000000000000000000000000000006', symbol: 'WETH' }, fees: [100, 500, 2500, 10000], via: [{ address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', symbol: 'USDC' }], deadlineInSwap: true },
      { id: 143, factory: '0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865', quoter: '0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997', router: '0x1b81D678ffb9C0263b24A97847620C99d213eB14', wrapped: { address: '0x3bd359C1119dA7Da1D913D1C4D2B7c461115433A', symbol: 'WMON' }, fees: [100, 500, 2500, 10000], via: [{ address: '0x754704Bc059F8C67012fEd69BC8A327a5aafb603', symbol: 'USDC' }], deadlineInSwap: true },
      { id: 324, factory: '0x1BB72E0CbbEA93c08f535fc7856E0338D7F7a8aB', quoter: '0x3d146FcE6c1006857750cBe8aF44f76a28041CCc', router: '0xD70C70AD87aa8D45b8D59600342FB3AEe76E3c68', wrapped: { address: '0x5AEa5775959fBC2557Cc8789bC1bf90A239D9a91', symbol: 'WETH' }, fees: [100, 500, 2500, 10000], via: [{ address: '0x3355df6D4c9C3035724Fd0e3914dE96A5a83aaf4', symbol: 'USDC.e' }, { address: '0x493257fD37EDB34451f62EDf8D2a0C418852bA4C', symbol: 'USDT' }], deadlineInSwap: true },
    ],
  },
  {
    name: 'sparkdex',
    tool: 'sparkdex-v3',
    chains: [
      { id: 14, factory: '0x8A2578d23d4C532cC9A98FaD91C0523f5efDE652', quoter: '0x5B5513c55fd06e2658010c121c37b07fC8e8B705', router: '0x8a1E35F5c98C4E85B36B7B253222eE17773b2781', wrapped: { address: '0x1D80c49BbBCd1C0911346656B529DF9E5c2F783d', symbol: 'WFLR' }, fees: [100, 500, 3000, 10000], via: [{ address: '0xFbDa5F676cB37624f28265A144A48B0d6e87d3b6', symbol: 'USDC.e' }, { address: '0xe7cd86e13AC4309349F30B3435a9d337750fC82D', symbol: 'USD₮0' }], deadlineInSwap: true },
    ],
  },
  {
    name: 'kodiak',
    tool: 'kodiak-v3',
    chains: [
      { id: 80094, factory: '0xD84CBf0B02636E7f53dB9E5e45A616E05d710990', quoter: '0x644C8D6E501f7C994B74F5ceA96abe65d0BA662B', router: '0xe301E48F77963D3F7DbD2a4796962Bd7f3867Fb4', wrapped: { address: '0x6969696969696969696969696969696969696969', symbol: 'WBERA' }, fees: [100, 500, 3000, 10000, 20000], via: [{ address: '0x549943e04f40284185054145c6E4e9568C1D3241', symbol: 'USDC.e' }, { address: '0x5d3a1Ff2b6BAb83b63cd9AD0787074081a52ef34', symbol: 'USDe' }, { address: '0x779Ded0c9e1022225f8E0630b35a9b54bE713736', symbol: 'USD₮0' }] },
    ],
  },
  {
    name: 'projectx',
    tool: 'projectx-v3',
    chains: [
      { id: 999, factory: '0xFf7B3e8C00e57ea31477c32A5B52a58Eea47b072', quoter: '0x239F11a7A3E08f2B8110D4CA9F6B95d4c8865258', router: '0x1EbDFC75FfE3ba3de61E7138a3E8706aC841Af9B', wrapped: { address: '0x5555555555555555555555555555555555555555', symbol: 'WHYPE' }, fees: [100, 200, 300, 400, 500, 1000, 1500, 2000, 3000, 10000, 20000], via: [{ address: '0xb88339CB7199b77E23DB6E890353E22632Ba630f', symbol: 'USDC' }, { address: '0xB8CE59FC3717ada4C02eaDF9682A9e934F625ebb', symbol: 'USD₮0' }], deadlineInSwap: true },
    ],
  },
  {
    name: 'hyperswap',
    tool: 'hyperswap-v3',
    chains: [
      { id: 999, factory: '0xB1c0fa0B789320044A6F623cFe5eBda9562602E3', quoter: '0x03A918028f22D9E1473B7959C927AD7425A45C7C', router: '0x6D99e7f6747AF2cDbB5164b6DD50e40D4fDe1e77', wrapped: { address: '0x5555555555555555555555555555555555555555', symbol: 'WHYPE' }, fees: [100, 500, 3000, 10000], via: [{ address: '0xb88339CB7199b77E23DB6E890353E22632Ba630f', symbol: 'USDC' }, { address: '0xB8CE59FC3717ada4C02eaDF9682A9e934F625ebb', symbol: 'USD₮0' }, { address: '0xca79db4B49f608eF54a5CB813FbEd3a6387bC645', symbol: 'USDXL' }] },
    ],
  },
  {
    name: 'agni',
    tool: 'agni-v3',
    chains: [
      { id: 5000, factory: '0x25780dc8Fc3cfBD75F33bFDAB65e969b603b2035', quoter: '0xc4aaDc921E1cdb66c5300Bc158a313292923C0cb', router: '0x319B69888b0d11cEC22caA5034e25FfFBDc88421', wrapped: { address: '0x78c1b0C915c4FAA5FffA6CAbf0219DA63d7f4cb8', symbol: 'WMNT' }, fees: [100, 500, 2500, 10000], via: [{ address: '0x779Ded0c9e1022225f8E0630b35a9b54bE713736', symbol: 'USDT0' }, { address: '0x201EBa5CC46D216Ce6DC03F6a759e8E766e956aE', symbol: 'USDT' }], deadlineInSwap: true, wrappedName: 'WMNT' },
    ],
  },
  {
    name: 'kumbaya',
    tool: 'kumbaya-v3',
    chains: [
      { id: 4326, factory: '0x68b34591f662508076927803c567Cc8006988a09', quoter: '0x1F1a8dC7E138C34b503Ca080962aC10B75384a27', router: '0xE5BbEF8De2DB447a7432A47EBa58924d94eE470e', wrapped: { address: '0x4200000000000000000000000000000000000006', symbol: 'WETH' }, fees: [100, 500, 3000, 10000], via: [{ address: '0xFAfDdbb3FC7688494971a79cc65DCa3EF82079E7', symbol: 'USDm' }, { address: '0xB8CE59FC3717ada4C02eaDF9682A9e934F625ebb', symbol: 'USDT0' }] },
    ],
  },
  {
    name: 'saphyre',
    tool: 'saphyre-v3',
    chains: [
      { id: 1329, factory: '0x179D9a5592Bc77050796F7be28058c51cA575df4', quoter: '0x38F759cf0Af1D0dcAEd723a3967A3B658738eDe9', router: '0x11DA6463D6Cb5a03411Dbf5ab6f6bc3997Ac7428', wrapped: { address: '0xE30feDd158A2e3b13e9badaeABaFc5516e95e8C7', symbol: 'WSEI' }, fees: [100, 500, 3000, 10000], via: [{ address: '0xe15fC38F6D8c56aF07bbCBe3BAf5708A2Bf42392', symbol: 'USDC' }, { address: '0x9151434b16b9763660705744891fA906F660EcC5', symbol: 'USD₮0' }], wrappedName: 'WSEI' },
    ],
  },
  {
    name: 'quickswap',
    tool: 'quickswap-v3',
    chains: [
      { id: 13371, factory: '0x56c2162254b0E4417288786eE402c2B41d4e181e', quoter: '0xE9CC37904875B459Fa5D0FE37680d36F1ED55e38', router: '0x6c28AeF8977c9B773996d0e8376d2EE379446F2f', wrapped: { address: '0x3A0C2Ba54D6CBd3121F01b96dFd20e99D1696C9D', symbol: 'WIMX' }, fees: [100, 500, 3000, 10000], via: [{ address: '0x6de8aCC0D406837030CE4dd28e7c08C5a96a30d2', symbol: 'USDC' }], deadlineInSwap: true, quoterKind: 'v1' },
    ],
  },
  {
    name: 'pangolin',
    tool: 'pangolin-v3',
    chains: [
      { id: 43114, factory: '0x1128F23D0bc0A8396E9FBC3c0c68f5EA228B8256', quoter: '0xA86522CCc412dBC4FA10991900FE46De95983822', router: '0x5485A0751a249225D3bA2f6f296551507e22547f', wrapped: { address: '0xB31f66AA3C1e785363F0875A1B74E27b85FD66c7', symbol: 'WAVAX' }, fees: [100, 500, 2500, 8000], via: [{ address: '0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E', symbol: 'USDC' }], deadlineInSwap: true },
    ],
  },
  {
    name: 'uniswap-oku',
    tool: 'uniswap-v3-oku',
    chains: [
      { id: 40, factory: '0xcb2436774C3e191c85056d248EF4260ce5f27A9D', quoter: '0x5911cB3633e764939edc2d92b7e1ad375Bb57649', router: '0xaa52bB8110fE38D0d2d2AF0B85C3A3eE622CA455', wrapped: { address: '0xD102cE6A4dB07D247fcc28F366A623Df0938CA9E', symbol: 'WTLOS' }, fees: [100, 500, 3000, 10000], via: [{ address: '0xF1815bd50389c46847f0Bda824eC8da914045D14', symbol: 'USDC.e' }] },
      { id: 43111, factory: '0x346239972d1fa486FC4a521031BC81bFB7D6e8a4', quoter: '0xcBa55304013187D49d4012F4d7e4B63a04405cd5', router: '0x864DDc9B50B9A0dF676d826c9B9EDe9F8913a160', wrapped: { address: '0x4200000000000000000000000000000000000006', symbol: 'WETH' }, fees: [100, 500, 3000, 10000], via: [{ address: '0xad11a8BEb98bbf61dbb1aa0F6d6F2ECD87b35afA', symbol: 'USDC.e' }] },
      { id: 9745, factory: '0xcb2436774C3e191c85056d248EF4260ce5f27A9D', quoter: '0xaa52bB8110fE38D0d2d2AF0B85C3A3eE622CA455', router: '0x807F4E281B7A3B324825C64ca53c69F0b418dE40', wrapped: { address: '0x6100E367285b01F48D07953803A2d8dCA5D19873', symbol: 'WXPL' }, fees: [100, 500, 3000, 10000], via: [{ address: '0xB8CE59FC3717ada4C02eaDF9682A9e934F625ebb', symbol: 'USDT0' }] },
      { id: 50, factory: '0xcb2436774C3e191c85056d248EF4260ce5f27A9D', quoter: '0x5911cB3633e764939edc2d92b7e1ad375Bb57649', router: '0xaa52bB8110fE38D0d2d2AF0B85C3A3eE622CA455', wrapped: { address: '0x951857744785E80e2De051c32EE7b25f9c458C42', symbol: 'WXDC' }, fees: [100, 500, 3000, 10000], via: [{ address: '0xfA2958CB79b0491CC627c1557F441eF849Ca8eb1', symbol: 'USDC' }] },
    ],
  },
  {
    name: 'bulbaswap',
    tool: 'bulbaswap-v3',
    chains: [
      { id: 2818, factory: '0xFf8578C2949148A6F19b7958aE86CAAb2779CDDD', quoter: '0xc312e6417D07Ae7Ba73FeF0832B1811194A7BbEf', router: '0xa7304d322219553d4A85c9cE8eB7462Dcaf6453C', wrapped: { address: '0x5300000000000000000000000000000000000011', symbol: 'WETH' }, fees: [100, 500, 3000, 10000], via: [{ address: '0xc7D67A9cBB121b3b0b9c053DD9f469523243379A', symbol: 'USDT' }, { address: '0xe7cd86e13AC4309349F30B3435a9d337750fC82D', symbol: 'USDT0' }, { address: '0xCfb1186F4e93D60E60a8bDd997427D1F33bc372B', symbol: 'USDC' }] },
    ],
  },
  {
    // Aerodrome and Velodrome, merged in October 2026.
    name: 'aero',
    tool: 'aero-slipstream',
    chains: [
      { id: 1, factory: '0xF4Fd2E6c5B60c5b365cd1B96DD6245E6D60414c2', quoter: '0x1dDfeC5058180C207F55BB77D95AcDd0d8227868', router: '0x9Ee35Bf1bd69a03c6F0393582030fCe8Bb93D418', wrapped: { address: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', symbol: 'WETH' }, fees: [1, 10, 50, 100, 150, 200, 250], via: [], deadlineInSwap: true, quoterKind: 'aero' },
      { id: 10, factory: '0xfeaB42D90055db3a0616249f76B6002D72266778', quoter: '0x1dDfeC5058180C207F55BB77D95AcDd0d8227868', router: '0x9Ee35Bf1bd69a03c6F0393582030fCe8Bb93D418', wrapped: { address: '0x4200000000000000000000000000000000000006', symbol: 'WETH' }, fees: [1, 10, 50, 100, 150, 200, 250], via: [], deadlineInSwap: true, quoterKind: 'aero' },
      { id: 4663, factory: '0xc63d7338c178e805c544B8f897066bD3BBcBE136', quoter: '0x1dDfeC5058180C207F55BB77D95AcDd0d8227868', router: '0x9Ee35Bf1bd69a03c6F0393582030fCe8Bb93D418', wrapped: { address: '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73', symbol: 'WETH' }, fees: [1, 10, 50, 100, 150, 200, 250], via: [], deadlineInSwap: true, quoterKind: 'aero' },
      { id: 8453, factory: '0x9CB220581b91b0C83223012FE69688b92aD07a76', quoter: '0x1dDfeC5058180C207F55BB77D95AcDd0d8227868', router: '0x9Ee35Bf1bd69a03c6F0393582030fCe8Bb93D418', wrapped: { address: '0x4200000000000000000000000000000000000006', symbol: 'WETH' }, fees: [1, 10, 50, 100, 150, 200, 250], via: [], deadlineInSwap: true, quoterKind: 'aero' },
      { id: 42161, factory: '0x88a60ee77392577c355C0acb2A8d476D5a4EC03a', quoter: '0x1dDfeC5058180C207F55BB77D95AcDd0d8227868', router: '0x9Ee35Bf1bd69a03c6F0393582030fCe8Bb93D418', wrapped: { address: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1', symbol: 'WETH' }, fees: [1, 10, 50, 100, 150, 200, 250], via: [], deadlineInSwap: true, quoterKind: 'aero' },
      { id: 57073, factory: '0x7660BF2aDefC687C22906112ca323d60A00358cF', quoter: '0x1dDfeC5058180C207F55BB77D95AcDd0d8227868', router: '0x9Ee35Bf1bd69a03c6F0393582030fCe8Bb93D418', wrapped: { address: '0x4200000000000000000000000000000000000006', symbol: 'WETH' }, fees: [1, 10, 50, 100, 150, 200, 250], via: [], deadlineInSwap: true, quoterKind: 'aero' },
    ],
  },
]

export const V2_EXCHANGES: V2Exchange[] = [
  {
    name: 'uniswap-v2',
    tool: 'uniswap-v2',
    chains: [
      { id: 1, factory: '0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f', router: '0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D', wrapped: { address: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', symbol: 'WETH' }, coin: 'ETH', via: [{ address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', symbol: 'USDC' }, { address: '0xdAC17F958D2ee523a2206206994597C13D831ec7', symbol: 'USDT' }, { address: '0x6B175474E89094C44Da98b954EedeAC495271d0F', symbol: 'DAI' }] },
      { id: 137, factory: '0x9e5A52f57b3038F1B8EeE45F28b3C1967e22799C', router: '0xedf6066a2b290C185783862C7F4776A2C8077AD1', wrapped: { address: '0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270', symbol: 'WPOL' }, coin: 'ETH', via: [{ address: '0xc2132D05D31c914a87C6611C10748AEb04B58e8F', symbol: 'USDT0' }, { address: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', symbol: 'USDC' }] },
      { id: 4663, factory: '0x8bcEaA40B9AcdfAedF85AdF4FF01F5Ad6517937f', router: '0x89e5DB8B5aA49aA85AC63f691524311AEB649eba', wrapped: { address: '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73', symbol: 'WETH' }, coin: 'ETH', via: [{ address: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168', symbol: 'USDG' }] },
      { id: 8453, factory: '0x8909Dc15e40173Ff4699343b6eB8132c65e18eC6', router: '0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24', wrapped: { address: '0x4200000000000000000000000000000000000006', symbol: 'WETH' }, coin: 'ETH', via: [{ address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', symbol: 'USDC' }] },
      { id: 42161, factory: '0xf1D7CC64Fb4452F05c498126312eBE29f30Fbcf9', router: '0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24', wrapped: { address: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1', symbol: 'WETH' }, coin: 'ETH', via: [{ address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', symbol: 'USDC' }, { address: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9', symbol: 'USD₮0' }] },
      { id: 59144, factory: '0x114A43DF6C5f54EBB8A9d70Cd1951D3dD68004c7', router: '0x8702463e73f74d0b6765aBceb314Ef07aCb92650', wrapped: { address: '0xe5D7C2a44FfDDf6b295A15c148167daaAf5Cf34f', symbol: 'WETH' }, coin: 'ETH', via: [{ address: '0x176211869cA2b568f2A7D4EE941E073a821EE1ff', symbol: 'USDC' }] },
    ],
  },
  {
    name: 'pancakeswap-v2',
    tool: 'pancakeswap-v2',
    chains: [
      { id: 1, factory: '0x1097053Fd2ea711dad45caCcc45EfF7548fCB362', router: '0xEfF92A263d31888d860bD50809A8D171709b7b1c', wrapped: { address: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', symbol: 'WETH' }, coin: 'ETH', via: [{ address: '0xdAC17F958D2ee523a2206206994597C13D831ec7', symbol: 'USDT' }, { address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', symbol: 'USDC' }] },
      { id: 56, factory: '0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73', router: '0x10ED43C718714eb63d5aA57B78B54704E256024E', wrapped: { address: '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c', symbol: 'WBNB' }, coin: 'ETH', via: [{ address: '0x55d398326f99059fF775485246999027B3197955', symbol: 'USDT' }, { address: '0xe9e7CEA3DedcA5984780Bafc599bD69ADd087D56', symbol: 'BUSD' }, { address: '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d', symbol: 'USDC' }] },
    ],
  },
  {
    name: 'quickswap-v2',
    tool: 'quickswap-v2',
    chains: [
      { id: 137, factory: '0x5757371414417b8C6CAad45bAeF941aBc7d3Ab32', router: '0xa5E0829CaCEd8fFDD4De3c43696c57F7D7A678ff', wrapped: { address: '0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270', symbol: 'WPOL' }, coin: 'ETH', via: [{ address: '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174', symbol: 'USDC' }, { address: '0xc2132D05D31c914a87C6611C10748AEb04B58e8F', symbol: 'USDT0' }] },
    ],
  },
  {
    name: 'vvs',
    tool: 'vvs-v2',
    chains: [
      { id: 25, factory: '0x3B44B2a187a7b3824131F8db5a74194D0a42Fc15', router: '0x145863Eb42Cf62847A6Ca784e6416C1682b1b2Ae', wrapped: { address: '0x5C7F8A570d578ED84E63fdFA7b1eE72dEae1AE23', symbol: 'WCRO' }, coin: 'ETH', via: [{ address: '0xc21223249CA28397B4B6541dfFaEcC539BfF0c59', symbol: 'USDC' }, { address: '0x66e428c3f67a68878562e79A0234c1F83c208770', symbol: 'USDT' }] },
    ],
  },
  {
    name: 'netswap',
    tool: 'netswap-v2',
    chains: [
      { id: 1088, factory: '0x70f51d68D16e8f9e418441280342BD43AC9Dff9f', router: '0x1E876cCe41B7b844FDe09E38Fa1cf00f213bFf56', wrapped: { address: '0xDeadDeAddeAddEAddeadDEaDDEAdDeaDDeAD0000', symbol: 'Metis' }, coin: 'Metis', via: [{ address: '0xbB06DCA3AE6887fAbF931640f67cab3e3a16F4dC', symbol: 'm.USDT' }, { address: '0xEA32A96608495e54156Ae48931A7c20f0dcc1a21', symbol: 'm.USDC' }] },
    ],
  },
  {
    name: 'lfj',
    tool: 'lfj-v1',
    chains: [
      { id: 43114, factory: '0x9Ad6C38BE94206cA50bb0d90783181662f0Cfa10', router: '0x60aE616a2155Ee3d9A68541Ba4544862310933d4', wrapped: { address: '0xB31f66AA3C1e785363F0875A1B74E27b85FD66c7', symbol: 'WAVAX' }, coin: 'AVAX', via: [{ address: '0xc7198437980c041c805A1EDcbA50c1Ce5db95118', symbol: 'USDT.e' }, { address: '0xA7D7079b0FEaD91F3e65f86E8915Cb59c1a4C664', symbol: 'USDC.e' }, { address: '0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E', symbol: 'USDC' }] },
    ],
  },
  {
    name: 'pangolin-v2',
    tool: 'pangolin-v2',
    chains: [
      { id: 43114, factory: '0xefa94DE7a4656D787667C749f7E1223D71E9FD88', router: '0xE54Ca86531e17Ef3616d22Ca28b0D458b6C89106', wrapped: { address: '0xB31f66AA3C1e785363F0875A1B74E27b85FD66c7', symbol: 'WAVAX' }, coin: 'AVAX', via: [{ address: '0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E', symbol: 'USDC' }, { address: '0xc7198437980c041c805A1EDcbA50c1Ce5db95118', symbol: 'USDT.e' }, { address: '0x9702230A8Ea53601f5cD2dc00fDBc13d4dF4A8c7', symbol: 'USDt' }] },
    ],
  },
]
