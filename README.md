# HollarHop

A small web page that moves HOLLAR between Polkadot Asset Hub and Hydration, and swaps it on Hydration.

Live: https://hollarhop.com

An independent, community-built tool. Swaps run on [Hydration](https://app.hydration.net). The code has not been audited, so check each transaction in your wallet before you approve it.

## What it does

**One click:** swap HOLLAR on Asset Hub for USDT, USDC or DOT on Asset Hub, with one signature. The transaction carries the whole trip: HOLLAR goes to Hydration, is swapped there, and the result comes back. If the price falls below your minimum, the swap stops and the HOLLAR comes back to Asset Hub, less the network costs. You need DOT for the fee, but no HDX.

**Step by step:**

1. **Bridge:** send HOLLAR from Asset Hub to Hydration.
2. **Swap:** swap HOLLAR for USDT, USDC, DOT, ETH, wstETH or tBTC on Hydration.
3. **Send back:** send the result, or HOLLAR itself, back to Asset Hub.

Each step is a separate transaction that you approve in your own wallet. The steps on Hydration need HDX for the fee.

## Safety

- There is no backend. The page talks directly to public RPC nodes of the two chains.
- The hosted page counts visits with [GoatCounter](https://www.goatcounter.com). It loads one image, runs no outside script, and sends no address or amount.
- It never sees your seed phrase or keys. Signing happens in your wallet extension.
- Funds always go to the account that signs. There is no recipient field and no added fee.
- Every transaction is dry-run on the live chain before you can sign it, and again just before signing. Transfers are also dry-run on the destination chain.
- Swaps have an enforced minimum. If the price falls below it, the swap does not happen and you keep your HOLLAR.
- Transfers between chains have no enforced minimum. The page shows the expected amount after the arrival fee.

A passing dry run is strong evidence, not a guarantee.

## Slippage

If you leave the field empty, the page measures the largest price drop over any 50 seconds in the last 10 minutes, on chain and for your amount. It uses twice that, with a minimum of 0.2%.

## Run it

You need Node.js 22.12 or later, and a browser with a Polkadot wallet extension. It has been used with Talisman; others that follow the same standard should work.

```sh
npm install
npm start
```

`npm run build` writes a static site to `dist/`, which any static host can serve from the root of a domain.

## Code

- `bridge.js`: chain logic. Connections, balances, dry runs, quotes, submitting and waiting for arrival.
- `main.js` and `index.html`: the page.

HOLLAR on Hydration must be addressed as `GeneralIndex 222` in XCM. With the contract address from Hydration's asset registry, the message leaves Hydration but Asset Hub rejects it with `UntrustedReserveLocation`.

Fees are paid in DOT on Asset Hub. On Hydration they are paid in HDX, or in the fee currency set for your account.

## Licence

The code is under the [MIT licence](LICENSE). The coin and network logos in `public/icons` come from [Galactic's asset metadata](https://github.com/galacticcouncil/intergalactic-asset-metadata). They belong to their owners and are not covered by it.
