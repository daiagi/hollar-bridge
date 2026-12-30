import { ApiPromise } from '@polkadot/api';
import { blake2AsHex, decodeAddress } from '@polkadot/util-crypto';
import { u8aConcat, u8aToHex } from '@polkadot/util';

export const CHAINS = {
  ah: { name: 'Asset Hub', para: 1000, urls: [
    'https://rpc-asset-hub-polkadot.stakeworld.io', 'https://polkadot-asset-hub-rpc.polkadot.io', 'https://asset-hub-polkadot.gatotech.network', 'https://asset-hub-polkadot-rpc.n.dwellir.com',
    'https://rpc-asset-hub-polkadot.helixstreet.io', 'https://rpc-asset-hub-polkadot.luckyfriday.io', 'https://statemint.api.onfinality.io/public',
  ], fee: { symbol: 'DOT', decimals: 10 }, explorer: 'https://assethub-polkadot.subscan.io/extrinsic/' },
  hy: { name: 'Hydration', para: 2034, urls: ['https://rpc.hydradx.cloud', 'https://hydration-rpc.n.dwellir.com'], fee: { symbol: 'HDX', decimals: 12 }, explorer: 'https://hydration-explorer.neckwork.net/extrinsic/' },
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
// `accounts` is where Asset Hub stores the coin's balances: the storage key of `account` in the
// assets, foreignAssets or system pallet for this coin, without the account at the end.
export const ASSETS = {
  HOLLAR: { decimals: 18, small: 10n ** 17n, hydrationId: 222, location: { ah: at(1, { Parachain: 2034 }, { GeneralIndex: 222 }), hy: at(0, { GeneralIndex: 222 }) },
    accounts: '0x30e64a56026f4b5e3c2d196283a9a17db99d880ec681799c0cf30e8886371da97513fd0e7ff280bfad87ebd14a4684a8010200c91f057903' },
  USDT: { decimals: 6, small: 100_000n, hydrationId: 10, location: assetHubToken(1984),
    accounts: '0x682a59d51ab9e48a8c8cc418ff9708d2b99d880ec681799c0cf30e8886371da9a319d0e87221ca1ee751c1529f201522c0070000' },
  USDC: { decimals: 6, small: 100_000n, hydrationId: 22, location: assetHubToken(1337),
    accounts: '0x682a59d51ab9e48a8c8cc418ff9708d2b99d880ec681799c0cf30e8886371da9e0956573baada8dd69fae1cff092d73739050000' },
  DOT: { decimals: 10, small: 500_000_000n, hydrationId: 5, location: everywhere({ parents: 1, interior: 'Here' }),
    accounts: '0x26aa394eea5630e07c48ae0c9558cef7b99d880ec681799c0cf30e8886371da9' },
  ETH: { decimals: 18, small: 4n * 10n ** 13n, hydrationId: 34, location: ethereum(),
    accounts: '0x30e64a56026f4b5e3c2d196283a9a17db99d880ec681799c0cf30e8886371da9ebadc79f8d931a3b5b3e69a257ca50fa0201090704' },
  wstETH: { decimals: 18, small: 3n * 10n ** 13n, hydrationId: 1000809, location: erc20('0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0'),
    accounts: '0x30e64a56026f4b5e3c2d196283a9a17db99d880ec681799c0cf30e8886371da98d7d4af3773418f0f2e8732e73f060f1020209070403007f39c581f595b53c5cb19bd0b3f8da6c935e2ca0' },
  tBTC: { decimals: 18, small: 10n ** 12n, hydrationId: 1000765, location: erc20('0x18084fba666a33d37592fa2633fd49a74dd93a88'),
    accounts: '0x30e64a56026f4b5e3c2d196283a9a17db99d880ec681799c0cf30e8886371da98975286e55332940453c347a574d032b0202090704030018084fba666a33d37592fa2633fd49a74dd93a88' },
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** One JSON-RPC call to one node. Resolves to its answer, which can be an `error` from the chain. */
async function ask(url, method, params, ms, stop) {
  const timeout = AbortSignal.timeout(ms);
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 1, jsonrpc: '2.0', method, params }),
    signal: stop ? AbortSignal.any([stop, timeout]) : timeout,
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}
const reason = ({ message, data }) => (data ? `${message}: ${data}` : message);

/**
 * One JSON-RPC call over plain HTTP. The next node is asked as well when one fails or has not
 * answered soon, and the first answer wins. No WebSockets: browsers cap those across all tabs and
 * extensions, and once a wallet extension has used them up a new one hangs without an error.
 */
async function request(key, method, params) {
  const { urls, name } = CHAINS[key];
  const large = /metadata/i.test(`${method} ${params[0]}`);
  const done = new AbortController();
  const attempt = async (url) => {
    done.signal.throwIfAborted();
    const answer = await ask(url, method, params, large ? 30_000 : 10_000, done.signal);
    done.abort();
    urls.sort((a, b) => (b === url) - (a === url)); // ask this node first from now on
    return answer;
  };
  let turn = Promise.resolve();
  const attempts = [...urls].map((url) => {
    const answer = turn.then(() => attempt(url));
    turn = turn.then(() => Promise.race([answer.catch(() => {}), sleep(large ? 5000 : 1500)]));
    return answer;
  });
  const { result, error } = await Promise.any(attempts).catch(() => {
    throw new Error(`${name} cannot be reached right now.`);
  });
  if (error) throw new Error(reason(error));
  return result;
}

// Metadata is over 1 MB per chain and changes only with a runtime upgrade. The API uses a saved
// copy only if it matches the chain's current version.
const metadataUrl = (key) => `/metadata/${key}`;
const loadMetadata = async (key) => (await (await caches.open('metadata')).match(metadataUrl(key)))?.json();
const saveMetadata = async (key, api) => (await caches.open('metadata')).put(metadataUrl(key),
  Response.json({ [`${api.genesisHash.toHex()}-${api.runtimeVersion.specVersion}`]: api.runtimeMetadata.toHex() }));

const opening = {};
/** Loads what is needed to build and dry-run transactions on a chain. Reading balances does not need it. */
export const open = (key) => (opening[key] ??= (async () => {
  const provider = {
    hasSubscriptions: false, isClonable: false, isConnected: true,
    connect: async () => {}, disconnect: async () => {}, on: () => () => {},
    send: (method, params) => request(key, method, params),
  };
  const metadata = await loadMetadata(key).catch(() => undefined);
  CHAINS[key].api = await ApiPromise.create({ provider, metadata, noInitWarn: true, throwOnConnect: true });
  saveMetadata(key, CHAINS[key].api).catch(() => {});
})().catch((error) => {
  opening[key] = undefined;
  throw error;
}));

/** Little-endian u128 at `offset` bytes into a hex value. */
const u128 = (hex, offset) => BigInt(`0x${hex.slice(2 + offset * 2, 34 + offset * 2).match(/../g).reverse().join('')}`);

export async function balances(chain, who) {
  const account = decodeAddress(who);
  const id = u8aToHex(account).slice(2);
  const entries = Object.entries(ASSETS);
  if (chain === 'hy') {
    // tokens.accounts is always 0 for HOLLAR because it is an ERC-20, so ask the runtime API.
    return Object.fromEntries(await Promise.all(entries.map(async ([symbol, { hydrationId }]) => {
      const asset = u8aToHex(new Uint8Array(new Uint32Array([hydrationId]).buffer));
      return [symbol, u128(await request('hy', 'state_call', ['CurrenciesApi_account', asset + id]), 0)];
    })));
  }
  const keys = entries.map(([, { accounts }]) => accounts + blake2AsHex(account, 128).slice(2) + id);
  const [{ changes }] = await request('ah', 'state_queryStorageAt', [keys]);
  const stored = new Map(changes);
  // An asset account starts with the balance. A system account has four u32 counters before it.
  return Object.fromEntries(entries.map(([symbol], i) => [symbol, stored.get(keys[i]) ? u128(stored.get(keys[i]), symbol === 'DOT' ? 16 : 0) : 0n]));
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

/** Runs the one message a transaction sends to `to` there, and returns what it did. */
async function dryRunMessage(from, to, effects) {
  const { api, name, para } = CHAINS[to];
  const messages = effects.forwardedXcms
    .filter(([location]) => location.toString().includes(`"parachain":${para}`))
    .flatMap(([, list]) => [...list]);
  if (messages.length !== 1) throw new Error(`Expected one message to ${name}, got ${messages.length}`);
  const run = await api.call.dryRunApi.dryRunXcm({ V5: at(1, { Parachain: CHAINS[from].para }) }, messages[0].toHex());
  if (run.isErr) throw new Error(`Dry run unavailable on ${name}: ${run.asErr}`);
  const { executionResult } = run.asOk;
  if (!executionResult.isComplete) {
    const reason = Object.keys(executionResult.toJSON().incomplete?.error?.error ?? {})[0] ?? executionResult.toString();
    throw new Error(`${name} would reject this transfer (${reason}). Usually the amount is too small.`);
  }
  return run.asOk;
}

/** Follows a transaction's messages to `to`, by way of Hydration for a swap that starts on Asset Hub. Returns the amount that arrives. */
async function dryRunArrival(from, to, effects, who) {
  const last = from === to ? await dryRunMessage('ah', 'hy', effects) : effects;
  const { emittedEvents } = await dryRunMessage(from === to ? 'hy' : from, to, last);
  const credited = emittedEvents.find((e) => /^Deposit(ed)?$/.test(e.method) && e.data.who?.eq(who));
  if (!credited) throw new Error(`Arrival on ${CHAINS[to].name} credits nothing to ${who}`);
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

/**
 * The whole trip as one transaction on Asset Hub: HOLLAR to Hydration, the swap, and the coin back.
 * If the swap gives less than `minimum`, the HOLLAR goes back to Asset Hub instead.
 */
const roundTrip = (output, amount, minimum, who) => {
  const { api } = CHAINS.ah;
  const id = api.createType('AccountId32', who).toHex();
  const beneficiary = at(0, { AccountId32: { network: null, id } });
  const { location: hollar } = ASSETS.HOLLAR;
  const { location: coin } = ASSETS[output];
  const all = (asset) => ({ Wild: { AllOf: { id: asset, fun: 'Fungible' } } });
  const deposit = { DepositAsset: { assets: { Wild: { AllCounted: 2 } }, beneficiary } };
  const arrive = (asset, fee) => [{ BuyExecution: { fees: { id: asset, fun: { Fungible: fee } }, weightLimit: 'Unlimited' } }, deposit];
  const assetHub = at(1, { Parachain: CHAINS.ah.para });
  return api.tx.polkadotXcm.transferAssetsUsingTypeAndThen(
    { V5: at(1, { Parachain: CHAINS.hy.para }) },
    { V5: [{ id: hollar.ah, fun: { Fungible: amount } }] },
    'DestinationReserve',
    { V5: hollar.ah },
    'DestinationReserve',
    { V5: [
      { SetErrorHandler: [{ DepositReserveAsset: { assets: all(hollar.hy), dest: assetHub, xcm: arrive(hollar.ah, amount / 2n) } }] },
      { SetAppendix: [{ RefundSurplus: null }, deposit] }, // whatever is left goes to the same account on Hydration
      { ExchangeAsset: { give: all(hollar.hy), want: [{ id: coin.hy, fun: { Fungible: minimum } }], maximal: true } },
      { InitiateReserveWithdraw: { assets: all(coin.hy), reserve: assetHub, xcm: arrive(coin.ah, minimum) } },
    ] },
    'Unlimited',
  );
};

// An empty route makes the runtime use the route stored on chain for this pair.
const sell = (output, amount, minimum) =>
  CHAINS.hy.api.tx.router.sell(ASSETS.HOLLAR.hydrationId, ASSETS[output].hydrationId, amount, minimum, []);

const executed = (effects) =>
  effects.emittedEvents.find((e) => e.section === 'router' && e.method === 'Executed').data;
const amountOut = (effects) => executed(effects).amountOut.toBigInt();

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
  // Encoded and decoded here, because the library would first load block details for every sample.
  const { params, type } = api.call.dryRunApi.dryRunCall.meta;
  const input = u8aConcat(...[{ system: { Signed: PROBE } }, call, 5].map((value, i) => api.createType(params[i].type, value).toU8a()));
  const head = (await api.rpc.chain.getHeader()).number.toNumber();
  const prices = await Promise.all(Array.from({ length: SAMPLES + 1 }, async (_, i) => {
    const hash = await request('hy', 'chain_getBlockHash', [head - (SAMPLES - i) * SAMPLE_BLOCKS]);
    const run = await request('hy', 'state_call', ['DryRunApi_dry_run_call', u8aToHex(input), hash]);
    return Number(amountOut(api.createType(type, run).asOk));
  }));
  return Math.max(0, ...prices.slice(1).map((price, i) => 100 * (1 - price / prices[i])));
}

/** Dry-runs one step. Without `slippagePct` a swap uses the recommended value. The returned `call` is exactly what gets signed. */
export async function quote({ from, to, input, output, amount, slippagePct, who }) {
  await Promise.all([open(from), open(to), open('hy')]); // every swap runs on Hydration
  const { api, name, fee } = CHAINS[from];
  if ((await balances(from, who))[input] < amount) throw new Error(`Not enough ${input} on ${name}`);
  const feeCurrency = from === 'hy' ? api.query.multiTransactionPayment.accountCurrencyMap(who) : undefined;
  const nativeBalance = feeBalance(from, who);
  // Any nonce and any 64-block lifetime give the same fee. Without them the library makes four more requests.
  const era = api.createType('ExtrinsicEra', { current: 0, period: 64 });
  const feeOf = async (tx) => (await tx.paymentInfo(who, { nonce: 0, era, blockHash: api.genesisHash })).partialFee.toBigInt();
  let call, effects, expected, swap, txFee;
  const whole = from === 'ah' && to === 'ah';
  if (from === to) {
    const one = 10n ** 18n;
    // From Asset Hub the swap is part of a round trip, so the first run finds out what reaches it.
    const [probe, small, drop] = await Promise.all([
      whole ? dryRun('ah', roundTrip(output, amount, 1n, who), who).then((run) => dryRunMessage('ah', 'hy', run)) : dryRun('hy', sell(output, amount, 0n), who),
      dryRun('hy', sell(output, one, 0n), PROBE),
      recentDrop(output, amount),
    ]);
    expected = amountOut(probe);
    const swapped = executed(probe).amountIn.toBigInt();
    // Twice the worst recent drop, rounded up to 0.1, at least 0.2.
    const recommended = Math.max(2, Math.ceil(drop * 20)) / 10;
    const slippage = slippagePct ?? recommended;
    swap = {
      drop,
      recommended,
      slippage,
      minimum: (expected * BigInt(Math.round((100 - slippage) * 100))) / 10000n,
      impact: Math.max(0, 100 * (1 - (Number(expected) * Number(one)) / (Number(amountOut(small)) * Number(swapped)))),
      route: probe.emittedEvents
        .filter((e) => e.section === 'broadcast')
        .map(({ data: { fillerType: f } }) => (f.isStableswap ? `${f.type} ${f.asStableswap}` : f.type)),
    };
    call = whole ? roundTrip(output, amount, swap.minimum, who) : sell(output, amount, swap.minimum);
    [effects, txFee] = await Promise.all([dryRun(from, call, who), feeOf(call)]);
    if (whole) {
      const arrives = await dryRunArrival(from, to, effects, who);
      swap.minimum -= expected - arrives; // what Asset Hub takes for the arrival
      swap.cost = amount - swapped;
      expected = arrives;
    }
  } else {
    call = transfer(from, to, input, amount, who);
    [effects, txFee] = await Promise.all([dryRun(from, call, who), feeOf(call)]);
    expected = await dryRunArrival(from, to, effects, who);
  }

  // Transaction fee plus the XCM delivery fee, which paymentInfo does not include.
  const delivery = effects.emittedEvents
    .filter((e) => api.events.polkadotXcm.FeesPaid.is(e))
    .flatMap((e) => [...e.data.fees])
    .reduce((sum, f) => sum + f.fun.asFungible.toBigInt(), 0n);
  const feeAmount = txFee + delivery;
  const feeAsset = (await feeCurrency)?.unwrapOr(null) ?? null;
  const paysNative = !feeAsset || feeAsset.isZero?.();
  if (paysNative && (await nativeBalance) < feeAmount) throw new Error(`Not enough ${fee.symbol} on ${name} for the fee`);

  return { from, to, input, output, amount, who, call, expected, swap, fee: feeAmount, feeAsset: paysNative ? null : feeAsset.toString() };
}

const LIFETIME = 64; // blocks in which a signed transaction is valid

/**
 * Repeats the dry run, then asks the wallet to sign a quote. Nothing is sent yet. The result is all
 * that `land` and `waitForArrival` need, so a reloaded page can carry on.
 */
export async function sign(q, signer) {
  const { api } = CHAINS[q.from];
  const effects = await dryRun(q.from, q.call, q.who);
  if (q.from !== 'hy' || q.to !== 'hy') await dryRunArrival(q.from, q.to, effects, q.who);
  const held = await balances(q.to, q.who);
  // The fee leaves the same balance when DOT comes back to Asset Hub.
  const before = held[q.output] - (q.from === 'ah' && q.output === 'DOT' ? q.fee : 0n);
  // A signature is tied to one block. The newest blocks can still be replaced, which would make the signature invalid.
  const blockHash = await api.rpc.chain.getFinalizedHead();
  const current = (await api.rpc.chain.getHeader(blockHash)).number.toNumber();
  const era = api.createType('ExtrinsicEra', { current, period: LIFETIME });
  const blockNumber = api.createType('BlockNumber', current).toHex(); // the library leaves this at 0 here
  const signPayload = (payload) => signer.signPayload({ ...payload, blockNumber });
  const signed = await q.call.signAsync(q.who, { signer: { signPayload }, era, blockHash });
  const first = (await api.rpc.chain.getHeader()).number.toNumber();
  // For a round trip: the HOLLAR that stays behind, and the Hydration block from which to look for the swap.
  const trip = q.from === 'ah' && q.to === 'ah' && {
    rest: (held.HOLLAR - q.amount).toString(),
    since: await headOf('hy'),
  };
  return { before: before.toString(), ...trip, amount: q.amount.toString(), hash: signed.hash.toHex(), signed: signed.toHex(), nonce: signed.nonce.toNumber(), first };
}

/**
 * Sends a signed transaction to every node, again and again until it is in a block: a single node
 * can accept a transaction and still lose it. Repeating is safe, because a nonce works only once.
 * Throws if the transaction failed, was refused or expired.
 */
export async function land({ from, who, hash, signed, nonce, first }) {
  await open(from);
  const { api, name, urls } = CHAINS[from];
  let refusal, lastAnswer;
  const send = async () => {
    const heard = (await Promise.all(urls.map((url) => ask(url, 'author_submitExtrinsic', [signed], 10_000).catch(() => undefined)))).filter(Boolean);
    lastAnswer = heard.map(({ error }) => (error ? `${error.code} ${reason(error)}` : 'accepted')).join('; ') || lastAnswer;
    return heard;
  };
  const sent = send().then((heard) => {
    // 1012 and 1013: the node has seen it before, so it may be waiting or already in a block.
    if (heard.length && heard.every(({ error }) => error && error.code !== 1012 && error.code !== 1013)) refusal = reason(heard[0].error);
  });
  let sentAt = Date.now();
  // From the finalized block it was signed on. Hydration can drop a dozen new blocks at once, so it can land before `first`.
  const start = api.createType('Extrinsic', signed).era.asMortalEra.birth(first);
  const last = start + LIFETIME + 5;
  const checked = new Set();
  for (;;) {
    let failure;
    try {
      const head = (await api.rpc.chain.getHeader()).number.toNumber();
      // Walks back by parent to a block it has checked, as new blocks can still be replaced by others with the same number.
      const walked = [];
      let blockHash = (await api.rpc.chain.getBlockHash(Math.min(head, last))).toHex();
      while (!checked.has(blockHash)) {
        const { block } = await api.rpc.chain.getBlock(blockHash);
        const index = block.extrinsics.findIndex((x) => x.hash.toHex() === hash);
        if (index >= 0) {
          const events = await (await api.at(blockHash)).query.system.events();
          failure = events.find(({ phase, event }) => phase.isApplyExtrinsic && phase.asApplyExtrinsic.eq(index) && event.section === 'system' && event.method === 'ExtrinsicFailed');
          if (!failure) return;
          break;
        }
        walked.push(blockHash);
        if (block.header.number.toNumber() <= start) break;
        blockHash = block.header.parentHash.toHex();
      }
      if (!failure) {
        walked.forEach((each) => checked.add(each));
        await sent;
        if (head > (refusal ? first + 5 : last)) {
          const unused = (await api.query.system.account(who)).nonce.toNumber() <= nonce;
          failure = { unsent: unused, message: `${refusal ? `${name} refused the transaction (${refusal}).` : `The transaction expired before ${name} put it in a block (nodes last said: ${lastAnswer ?? 'nothing'}).`} ${unused ? 'Nothing was sent and your coins have not moved. You can try again.' : 'Check the explorer before you retry.'}` };
        } else {
          if (!refusal && Date.now() - sentAt > 6000) {
            sentAt = Date.now();
            send();
          }
          await sleep(1000);
        }
      }
    } catch {
      await sleep(2000); // A node that is slow or behind says nothing about the transaction.
    }
    if (failure) throw Object.assign(new Error(failure.message ?? `Failed on ${name}: ${explain(api, failure.event.data[0])}`), { unsent: failure.unsent });
  }
}

/**
 * Watches the destination balance until 5 minutes after `started`. Returns the amount `received`,
 * or the HOLLAR `returned` when a round trip stopped at the swap, or neither when time is up.
 */
export async function waitForArrival({ to, output, who, before, expected, started, rest, amount }) {
  for (;;) {
    // A lost connection says nothing about the transfer, so keep trying.
    const now = await balances(to, who).catch(() => undefined);
    if (now && now[output] - before >= expected / 2n) return { received: now[output] - before };
    const back = now && rest !== undefined ? now.HOLLAR - BigInt(rest) : 0n;
    // The full amount means a node that has not seen it leave yet: a return always costs something.
    if (back >= BigInt(amount ?? 0) / 2n && back > 0n && back < BigInt(amount)) return { returned: back };
    if (Date.now() - started > 300_000) return {};
    await sleep(3000);
  }
}

/**
 * The first event in these blocks that `find` picks, as "block-index", the way explorers name it.
 * `seen` keeps results by hash, as new blocks can still be replaced.
 */
async function locate(chain, numbers, find, seen = new Map()) {
  const { rpc, query } = CHAINS[chain].api;
  const found = await Promise.all(numbers.map(async (number) => {
    const hash = (await rpc.chain.getBlockHash(number)).toHex();
    if (!seen.has(hash)) seen.set(hash, find(await query.system.events.at(hash)));
    return seen.get(hash) >= 0 ? `${number}-${seen.get(hash)}` : undefined;
  }));
  return found.find(Boolean);
}
const headOf = async (chain) => (await CHAINS[chain].api.rpc.chain.getHeader()).number.toNumber();
const range = (from, to) => Array.from({ length: Math.max(to - from + 1, 0) }, (_, i) => from + i);

/** Returns a function that looks for a round trip's swap on Hydration. */
export function swapFinder({ who, output, amount, since }) {
  const seen = new Map();
  const isSwap = ({ event: { section, method, data } }) => section === 'router' && method === 'Executed'
    && data.assetIn.eq(ASSETS.HOLLAR.hydrationId) && data.assetOut.eq(ASSETS[output].hydrationId)
    && data.amountIn.toBigInt() < BigInt(amount) && data.amountIn.toBigInt() > BigInt(amount) / 2n;
  // Every trip leaves a trace of HOLLAR in the user's account there.
  const isTrace = ({ event: { section, method, data } }) => section === 'currencies' && method === 'Deposited' && data.who.eq(who);
  return async () => {
    await open('hy');
    const numbers = range(since, Math.min(await headOf('hy'), since + 100));
    return locate('hy', numbers, (events) => (events.some(isTrace) ? events.findIndex(isSwap) : -1), seen);
  };
}

/** The event on Asset Hub in which a round trip's coin arrived. Searches back from the newest, where it usually is. */
export async function findArrival({ who, output, expected, first }) {
  await open('ah');
  // Arrivals happen outside of transactions, unlike a refunded fee.
  const isArrival = ({ phase, event: { section, method, data } }) => !phase.isApplyExtrinsic
    && /^(assets|foreignAssets|balances)$/.test(section) && /^(Deposit(ed)?|Issued|Minted)$/.test(method)
    && (data.who ?? data.owner)?.eq(who) && data.amount.toBigInt() > BigInt(expected) / 2n
    && (section === 'balances') === (output === 'DOT');
  for (let to = Math.min(await headOf('ah'), first + 250); to > first; to -= 10) {
    const event = await locate('ah', range(Math.max(to - 9, first), to), (events) => events.findIndex(isArrival));
    if (event) return event;
  }
}
