import { ApiPromise, WsProvider } from '@polkadot/api';

export const CHAINS = {
  ah: { name: 'Asset Hub', para: 1000, urls: [
    'wss://polkadot-asset-hub-rpc.polkadot.io', 'wss://rpc-asset-hub-polkadot.stakeworld.io', 'wss://rpc-asset-hub-polkadot.luckyfriday.io', 'wss://asset-hub-polkadot.gatotech.network',
    'wss://rpc-asset-hub-polkadot.helixstreet.io', 'wss://asset-hub-polkadot-rpc.n.dwellir.com', 'wss://statemint.api.onfinality.io/public-ws',
  ], fee: { symbol: 'DOT', decimals: 10 }, explorer: 'https://assethub-polkadot.subscan.io/extrinsic/' },
  hy: { name: 'Hydration', para: 2034, urls: ['wss://rpc.hydradx.cloud', 'wss://hydration-rpc.n.dwellir.com'], fee: { symbol: 'HDX', decimals: 12 }, explorer: 'https://hydration.subscan.io/extrinsic/' },
};

const at = (parents, ...x) => ({ parents, interior: { [`X${x.length}`]: x } });

// `location` is the asset id as each chain accepts it in XCM. On Hydration HOLLAR must be
// GeneralIndex 222: with the contract address from the asset registry the message leaves
// Hydration but Asset Hub rejects it (UntrustedReserveLocation).
const assetHubToken = (id) => {
  const local = [{ PalletInstance: 50 }, { GeneralIndex: id }];
  return { ah: at(0, ...local), hy: at(1, { Parachain: 1000 }, ...local) };
};
const everywhere = (location) => ({ ah: location, hy: location });
const ethereum = (...x) => everywhere(at(2, { GlobalConsensus: { Ethereum: { chainId: 1 } } }, ...x));
const erc20 = (key) => ethereum({ AccountKey20: { network: null, key } });

// `small` is worth roughly 0.10 USD; balances below it are hidden.
// Every coin here can be bought with HOLLAR through a route stored on Hydration and can pay its
// own arrival fee on Asset Hub. Coins without a DOT pool there (AAVE, LINK, LDO...) fail as TooExpensive.
export const ASSETS = {
  HOLLAR: { decimals: 18, small: 10n ** 17n, hydrationId: 222, location: { ah: at(1, { Parachain: 2034 }, { GeneralIndex: 222 }), hy: at(0, { GeneralIndex: 222 }) } },
  USDT: { decimals: 6, small: 100_000n, hydrationId: 10, location: assetHubToken(1984) },
  USDC: { decimals: 6, small: 100_000n, hydrationId: 22, location: assetHubToken(1337) },
  DOT: { decimals: 10, small: 500_000_000n, hydrationId: 5, location: everywhere({ parents: 1, interior: 'Here' }) },
  ETH: { decimals: 18, small: 4n * 10n ** 13n, hydrationId: 34, location: ethereum() },
  wstETH: { decimals: 18, small: 3n * 10n ** 13n, hydrationId: 1000809, location: erc20('0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0') },
  tBTC: { decimals: 18, small: 10n ** 12n, hydrationId: 1000765, location: erc20('0x18084fba666a33d37592fa2633fd49a74dd93a88') },
};

const within = (ms, promise) => Promise.race([promise, new Promise((_, reject) => setTimeout(reject, ms, new Error('Timed out')))]);

// Metadata is over 1 MB per chain and changes only with a runtime upgrade. The API uses a saved
// copy only if it matches the chain's current version.
const metadataUrl = (key) => `/metadata/${key}`;
const loadMetadata = async (key) => (await (await caches.open('metadata')).match(metadataUrl(key)))?.json();
const saveMetadata = async (key, api) => (await caches.open('metadata')).put(metadataUrl(key),
  Response.json({ [`${api.genesisHash.toHex()}-${api.runtimeVersion.specVersion}`]: api.runtimeMetadata.toHex() }));

/**
 * Public nodes often stall without an error. So ask all of them for something tiny, load the chain
 * from the first that answers, and move on to the next one if that stalls.
 */
async function open(key) {
  const chain = CHAINS[key];
  if (chain.api) return;
  const { name, urls } = chain;
  const metadata = await loadMetadata(key).catch(() => undefined);
  // Each provider starts at its own node and falls back to the others if the connection drops later.
  const providers = urls.map((url) => new WsProvider([url, ...urls.filter((other) => other !== url)]));
  const answers = new Map(providers.map((provider) =>
    [provider, provider.isReady.then(() => provider.send('chain_getHeader', [])).then(() => provider)]));
  let used;
  try {
    while (!used) {
      const provider = await within(30_000, Promise.any(answers.values()));
      answers.delete(provider);
      chain.api = await within(15_000, ApiPromise.create({ provider, metadata, noInitWarn: true })).catch(() => undefined);
      if (chain.api) used = provider;
    }
  } catch {
    throw new Error(`None of the ${urls.length} public ${name} nodes answered in time. Try again in a moment.`);
  } finally {
    for (const provider of providers) if (provider !== used) provider.disconnect().catch(() => {});
  }
  saveMetadata(key, chain.api).catch(() => {});
}

export const connect = () => Promise.all([open('ah'), open('hy')]);

export async function balances(chain, who) {
  const { api } = CHAINS[chain];
  const entries = Object.entries(ASSETS);
  if (chain === 'hy') {
    // tokens.accounts is always 0 for HOLLAR because it is an ERC-20, so ask the runtime API.
    return Object.fromEntries(await Promise.all(entries.map(async ([symbol, { hydrationId }]) =>
      [symbol, (await api.call.currenciesApi.account(hydrationId, who)).free.toBigInt()])));
  }
  const held = (await api.call.fungiblesApi.queryAccountBalances(who)).asOk.asV5;
  return Object.fromEntries(entries.map(([symbol, { location }]) => {
    const id = api.createType('StagingXcmV5Location', location.ah).toHex();
    return [symbol, held.find((a) => a.id.toHex() === id)?.fun.asFungible.toBigInt() ?? 0n];
  }));
}

const feeBalance = async (chain, who) => {
  const { free, frozen } = (await CHAINS[chain].api.query.system.account(who)).data;
  return free.toBigInt() - frozen.toBigInt();
};

const explain = (api, error) => {
  if (!error.isModule) return error.toString();
  const { section, name, docs } = api.registry.findMetaError(error.asModule);
  return `${section}.${name} ${docs.join(' ')}`;
};

async function dryRun(chain, call, who) {
  const { api, name } = CHAINS[chain];
  const run = await api.call.dryRunApi.dryRunCall({ system: { Signed: who } }, call.method.toHex(), 5);
  if (run.isErr) throw new Error(`Dry run unavailable on ${name}: ${run.asErr}`);
  const { executionResult } = run.asOk;
  if (executionResult.isErr) throw new Error(`Transaction on ${name} would fail: ${explain(api, executionResult.asErr.error)}`);
  return run.asOk;
}

/** Runs the forwarded message on the destination chain and returns the amount credited to `who`. */
async function dryRunArrival(from, to, effects, who) {
  const { api, name, para } = CHAINS[to];
  const messages = effects.forwardedXcms
    .filter(([location]) => location.toString().includes(`"parachain":${para}`))
    .flatMap(([, list]) => [...list]);
  if (messages.length !== 1) throw new Error(`Expected one message to ${name}, got ${messages.length}`);
  const run = await api.call.dryRunApi.dryRunXcm({ V5: at(1, { Parachain: CHAINS[from].para }) }, messages[0].toHex());
  if (run.isErr) throw new Error(`Dry run unavailable on ${name}: ${run.asErr}`);
  const { executionResult, emittedEvents } = run.asOk;
  if (!executionResult.isComplete) {
    const reason = Object.keys(executionResult.toJSON().incomplete?.error?.error ?? {})[0] ?? executionResult.toString();
    throw new Error(`${name} would reject this transfer (${reason}). Usually the amount is too small.`);
  }
  const credited = emittedEvents.find((e) => /^Deposit(ed)?$/.test(e.method) && e.data.who?.eq(who));
  if (!credited) throw new Error(`Arrival on ${name} credits nothing to ${who}`);
  return credited.data.amount.toBigInt();
}

const transfer = (from, to, symbol, amount, who) => {
  const { api } = CHAINS[from];
  const id = api.createType('AccountId32', who).toHex();
  const asset = ASSETS[symbol].location[from];
  // Hydration holds the HOLLAR reserve. Asset Hub holds the reserve of everything else.
  const reserve = symbol === 'HOLLAR' && from === 'hy' ? 'LocalReserve' : 'DestinationReserve';
  return api.tx.polkadotXcm.transferAssetsUsingTypeAndThen(
    { V5: at(1, { Parachain: CHAINS[to].para }) },
    { V5: [{ id: asset, fun: { Fungible: amount } }] },
    reserve,
    { V5: asset },
    reserve,
    { V5: [{ DepositAsset: { assets: { Wild: { AllCounted: 1 } }, beneficiary: at(0, { AccountId32: { network: null, id } }) } }] },
    'Unlimited',
  );
};

// An empty route makes the runtime use the route stored on chain for this pair.
const sell = (output, amount, minimum) =>
  CHAINS.hy.api.tx.router.sell(ASSETS.HOLLAR.hydrationId, ASSETS[output].hydrationId, amount, minimum, []);

const amountOut = (effects) =>
  effects.emittedEvents.find((e) => e.section === 'router' && e.method === 'Executed').data.amountOut.toBigInt();

// Asset Hub's own account on Hydration. It backs all HOLLAR on Asset Hub, so read-only price
// probes from it are always funded, also at past blocks where the user held nothing.
const PROBE = `0x7369626ce8030000${'00'.repeat(24)}`;
const PROBE_MAX = 100_000n * 10n ** 18n;

const SAMPLE_BLOCKS = 20; // 50 seconds, about the time from quote to inclusion
const SAMPLES = 12;

/** Largest price drop, in percent, over any 50 seconds of the last 10 minutes, measured on chain. */
async function recentDrop(output, amount) {
  const { api } = CHAINS.hy;
  const call = sell(output, amount < PROBE_MAX ? amount : PROBE_MAX, 0n).method.toHex();
  const head = (await api.rpc.chain.getHeader()).number.toNumber();
  const prices = await Promise.all(Array.from({ length: SAMPLES + 1 }, async (_, i) => {
    const past = await api.at(await api.rpc.chain.getBlockHash(head - (SAMPLES - i) * SAMPLE_BLOCKS));
    return Number(amountOut((await past.call.dryRunApi.dryRunCall({ system: { Signed: PROBE } }, call, 5)).asOk));
  }));
  return Math.max(0, ...prices.slice(1).map((price, i) => 100 * (1 - price / prices[i])));
}

/** Dry-runs one step. Without `slippagePct` a swap uses the recommended value. The returned `call` is exactly what gets signed. */
export async function quote({ from, to, input, output, amount, slippagePct, who }) {
  const { api, name, fee } = CHAINS[from];
  if ((await balances(from, who))[input] < amount) throw new Error(`Not enough ${input} on ${name}`);
  let call, effects, expected, swap;
  if (from === to) {
    const one = 10n ** 18n;
    const [probe, small, drop] = await Promise.all([
      dryRun(from, sell(output, amount, 0n), who),
      dryRun(from, sell(output, one, 0n), PROBE),
      recentDrop(output, amount),
    ]);
    expected = amountOut(probe);
    // Twice the worst recent drop, rounded up to 0.1, at least 0.2.
    const recommended = Math.max(2, Math.ceil(drop * 20)) / 10;
    const slippage = slippagePct ?? recommended;
    swap = {
      drop,
      recommended,
      slippage,
      minimum: (expected * BigInt(Math.round((100 - slippage) * 100))) / 10000n,
      impact: Math.max(0, 100 * (1 - (Number(expected) * Number(one)) / (Number(amountOut(small)) * Number(amount)))),
      route: probe.emittedEvents
        .filter((e) => e.section === 'broadcast')
        .map(({ data: { fillerType: f } }) => (f.isStableswap ? `${f.type} ${f.asStableswap}` : f.type)),
    };
    call = sell(output, amount, swap.minimum);
    effects = await dryRun(from, call, who);
  } else {
    call = transfer(from, to, input, amount, who);
    effects = await dryRun(from, call, who);
    expected = await dryRunArrival(from, to, effects, who);
  }

  // Transaction fee plus the XCM delivery fee, which paymentInfo does not include.
  const delivery = effects.emittedEvents
    .filter((e) => api.events.polkadotXcm.FeesPaid.is(e))
    .flatMap((e) => [...e.data.fees])
    .reduce((sum, f) => sum + f.fun.asFungible.toBigInt(), 0n);
  const feeAmount = (await call.paymentInfo(who)).partialFee.toBigInt() + delivery;
  const feeAsset = from === 'hy' ? (await api.query.multiTransactionPayment.accountCurrencyMap(who)).unwrapOr(null) : null;
  const paysNative = !feeAsset || feeAsset.isZero?.();
  if (paysNative && (await feeBalance(from, who)) < feeAmount) throw new Error(`Not enough ${fee.symbol} on ${name} for the fee`);

  return { from, to, input, output, amount, who, call, expected, swap, fee: feeAmount, feeAsset: paysNative ? null : feeAsset.toString() };
}

/**
 * Repeats the dry run, then signs and submits a quote. Resolves once it is in a block.
 * `onSubmitted` gets what `waitForArrival` needs, so a reloaded page can keep watching.
 */
export async function submit(q, signer, onSubmitted) {
  const { api, name } = CHAINS[q.from];
  const effects = await dryRun(q.from, q.call, q.who);
  if (q.from !== q.to) await dryRunArrival(q.from, q.to, effects, q.who);
  const before = (await balances(q.to, q.who))[q.output];
  let submitted = false;
  await new Promise((resolve, reject) => {
    q.call.signAndSend(q.who, { signer }, ({ status, dispatchError, txHash, isError }) => {
      if (!submitted) {
        submitted = true;
        onSubmitted({ before, hash: txHash.toHex() });
      }
      if (dispatchError) reject(new Error(`Failed on ${name}: ${explain(api, dispatchError)}`));
      else if (status.isInBlock || status.isFinalized) resolve();
      else if (isError) reject(new Error(`${name} dropped the transaction (${status.type})`));
    }).catch(reject);
  });
}

/** Watches the destination balance until 5 minutes after `started`. Returns the amount received, if any. */
export async function waitForArrival({ to, output, who, before, expected, started }) {
  for (;;) {
    // A lost connection says nothing about the transfer, so keep trying.
    const now = await balances(to, who).catch(() => undefined);
    if (now && now[output] - before >= expected / 2n) return now[output] - before;
    if (Date.now() - started > 300_000) return undefined;
    await new Promise((r) => setTimeout(r, 3000));
  }
}
