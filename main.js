import { encodeAddress } from '@polkadot/util-crypto';
import { ASSETS, CHAINS, balances, findArrival, land, open, quote, sign, swapFinder, waitForArrival } from './bridge.js';

const $ = (selector, root = document) => root.querySelector(selector);
const el = (tag, props, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};

const SWAPPABLE = Object.keys(ASSETS).filter((symbol) => symbol !== 'HOLLAR');
// `coin` is the one the user picks: what a swap buys, or what a transfer sends.
const makeStep = (step) => ({ ...step, isSwap: step.from === step.to, amount: '', done: false });
// The whole trip with one signature. The other coins are swapped step by step until they are tried this way.
const TRIP = makeStep({ title: 'Swap', from: 'ah', to: 'ah', coin: 'USDT', choices: ['USDT', 'USDC', 'DOT'] });
const isTrip = ({ from, to }) => from === 'ah' && to === 'ah';
const STEPS = [
  { title: 'Bridge', from: 'ah', to: 'hy', coin: 'HOLLAR', choices: ['HOLLAR'] },
  { title: 'Swap', from: 'hy', to: 'hy', coin: 'USDT', choices: SWAPPABLE },
  { title: 'Send back', from: 'hy', to: 'ah', coin: 'USDT', choices: ['HOLLAR', ...SWAPPABLE] },
].map(makeStep);
const inputOf = (s) => (s.isSwap ? 'HOLLAR' : s.coin);
const STAGES = ['Approved', 'Confirmed', 'Received'];

let step = localStorage.getItem('mode') === 'steps' ? STEPS[0] : TRIP;
let lastStep = STEPS[0]; // where the step by step mode reopens
let account; // { address, name, wallet, signer }
let held = {}; // { ah, hy }: symbol to balance, each missing until loaded
let offline = {}; // { ah, hy }: why the last balance request failed
let quoted = {}; // { q } or { error } or { loading }
let failure = ''; // why the last transaction or wallet request failed
let receipt; // { tx, step, amount } while the card shows a transaction instead of the form
let approving; // the transaction waiting for the wallet; not saved, because nothing was sent yet
let activity = JSON.parse(localStorage.getItem('activity') ?? '[]');

function format(value, decimals) {
  const digits = value.toString().padStart(decimals + 1, '0');
  const fraction = digits.slice(-decimals).replace(/0+$/, '');
  return digits.slice(0, -decimals) + (fraction && `.${fraction}`);
}
// Cut, never rounded up: 4 decimals from 1 upwards, 4 significant digits below 1.
function short(value, decimals) {
  const [whole, fraction = ''] = format(value, decimals).split('.');
  const digits = whole === '0' ? fraction.search(/[1-9]/) + 4 : 4;
  const cut = fraction.slice(0, digits).replace(/0+$/, '');
  return BigInt(whole).toLocaleString('en-US') + (cut && `.${cut}`);
}
const show = (value, symbol) => `${short(value, ASSETS[symbol].decimals)} ${symbol}`;
const exact = (value, symbol) => `${format(value, ASSETS[symbol].decimals)} ${symbol}`;

/** The typed amount, or undefined when it is not a usable number. */
function parse(text, symbol) {
  const { decimals } = ASSETS[symbol];
  const [, whole, fraction = ''] = text.trim().match(/^(\d+)(?:\.(\d*))?$/) ?? [];
  if (!whole || fraction.length > decimals) return undefined;
  return BigInt(whole + fraction.padEnd(decimals, '0')) || undefined;
}

// Asset Hub and Hydration both use the Polkadot address format; wallets often hand out the generic one.
const polkadotAddress = (address) => encodeAddress(address, 0);
const brief = (address) => `${address.slice(0, 6)}…${address.slice(-6)}`;

const icon = (name) => el('img', { src: `/icons/${name}.${name === 'wstETH' ? 'png' : 'svg'}`, alt: '' });
const logo = (symbol, chain) => el('span', { className: 'logo' }, icon(symbol), icon(chain));

function fillTable(table, rows) {
  table.replaceChildren(...rows.map(([head, ...cells]) =>
    el('tr', {}, el('th', {}, ...[head].flat()), ...cells.map((cell) => el('td', {}, cell)))));
}

/** Shows a menu and resolves to the chosen value, or undefined when it is closed. */
function pick(title, options) {
  const dialog = $('dialog');
  return new Promise((resolve) => {
    let chosen;
    $('h2', dialog).textContent = title;
    $('div', dialog).replaceChildren(...options.map(({ value, label, note = '', image }) => el('button', {
      onclick() {
        chosen = value;
        dialog.close();
      },
    }, ...(image ? [image] : []), el('span', {}, label), ...(note ? [el('span', { className: 'dim' }, note)] : []))));
    dialog.onclick = (event) => event.target === dialog && dialog.close();
    dialog.onclose = () => resolve(chosen);
    dialog.showModal();
  });
}

// ---- Quote

let quoteVersion = 0;
let quoteTimer;
function requote(delay = 500) {
  const version = ++quoteVersion;
  clearTimeout(quoteTimer);
  const input = inputOf(step);
  const amount = parse(step.amount, input);
  quoted = {};
  if (account && amount && amount <= held[step.from]?.[input] && !approving) {
    quoted = { loading: true };
    quoteTimer = setTimeout(() => runQuote(version, amount), delay);
  }
  render();
}

async function runQuote(version, amount) {
  const { from, to, isSwap, coin } = step;
  let result;
  try {
    const text = isSwap ? $('#slippage').value.trim() : '';
    const slippagePct = text ? Number(text) : undefined;
    if (text && !(slippagePct >= 0 && slippagePct <= 5)) throw new Error('Max slippage must be between 0 and 5%, or empty for the recommended value.');
    result = { q: await quote({ from, to, input: inputOf(step), output: coin, amount, slippagePct, who: account.address }) };
  } catch (error) {
    result = { error: error.message };
  }
  if (version !== quoteVersion) return;
  quoted = result;
  render();
  // Prices move, so keep the quote fresh. The old one stays usable until the new one is in.
  if (result.q) quoteTimer = setTimeout(() => runQuote(version, amount), 30_000);
}

// ---- Transactions

const unfinished = () => activity.filter((tx) => tx.stage < 3 && !tx.error);
/** The unfinished transaction a new one has to wait for: it is not in a block yet, or its arrival is read from the same balance. */
const blocker = (q) => unfinished().find((tx) => tx.who === q.who && (
  (tx.stage === 1 && tx.from === q.from)
  || (tx.to === q.from && tx.output === q.input)
  || (tx.to === q.to && tx.output === q.output)
  // A round trip can bring its HOLLAR back to Asset Hub.
  || (isTrip(tx) && ((q.from === 'ah' && q.input === 'HOLLAR') || (q.to === 'ah' && q.output === 'HOLLAR')))));
const save = () => localStorage.setItem('activity', JSON.stringify(activity));

async function send() {
  const { q } = quoted;
  const sent = step;
  failure = '';
  quoteVersion++;
  clearTimeout(quoteTimer);
  const title = sent.isSwap ? `Swap ${show(q.amount, q.input)} for ${q.output}` : `Send ${show(q.amount, q.input)} to ${CHAINS[q.to].name}`;
  const tx = { title, from: q.from, to: q.to, input: q.input, output: q.output, who: q.who, expected: q.expected.toString(), stage: 0,
    paid: show(q.amount, q.input), least: q.swap && show(q.swap.minimum, q.output) };
  approving = tx;
  receipt = { tx, step: sent, amount: sent.amount };
  $('#receipt').style.minHeight = `${$('#form').offsetHeight}px`; // so the page does not jump
  render();
  $('#receipt h2').focus();
  try {
    Object.assign(tx, await sign(q, account.signer), { started: Date.now(), stage: 1 });
    activity = [tx, ...activity].slice(0, 20);
    save();
  } catch (error) {
    failure = error.message;
  }
  approving = undefined;
  if (failure) {
    receipt = undefined;
    render();
    await refreshBalances();
    requote(0);
    return;
  }
  sent.amount = '';
  if (step === sent) $('#amount').value = '';
  requote(0);
  await track(tx);
  if (tx.stage > 1) sent.done = true;
  requote(0);
}

const SLOW = 20_000;

/** Follows a signed transaction into a block and to its arrival, also after a page reload. */
/** Notes a round trip's swap on Hydration. It is only shown, so a failed lookup changes nothing else. */
async function followSwap(tx, arrival) {
  const find = swapFinder(tx);
  const look = async () => { tx.swapEvent = await find().catch(() => undefined) ?? tx.swapEvent; };
  let over = false;
  arrival.then(() => { over = true; });
  while (!over && !tx.swapEvent) {
    await look();
    if (tx.swapEvent) {
      save();
      render();
    } else await Promise.race([arrival, new Promise((resolve) => setTimeout(resolve, 3000))]);
  }
  await arrival;
  await look(); // by now its block is settled
}

async function track(tx) {
  try {
    if (tx.stage === 1 && tx.signed) {
      setTimeout(render, SLOW + 100);
      await land(tx);
      tx.stage = 2;
      save();
      refreshBalances();
    }
    const arrival = waitForArrival({ ...tx, before: BigInt(tx.before), expected: BigInt(tx.expected), started: Date.now() });
    if (tx.since) await followSwap(tx, arrival);
    const { received, returned } = await arrival;
    if (received) Object.assign(tx, { stage: 3, received: received.toString(), seconds: Math.round((Date.now() - tx.started) / 1000) });
    else if (returned) Object.assign(tx, { returned: returned.toString(), error: `The swap did not reach your minimum, so it stopped. ${show(returned, 'HOLLAR')} is back in your account on Asset Hub.` });
    else tx.error = `No ${tx.output} seen on ${CHAINS[tx.to].name} within 5 minutes. Check the explorer before you retry.`;
  } catch (error) {
    tx.error = error.message;
    if (error.unsent) delete tx.hash;
  }
  delete tx.signed;
  save();
  await refreshBalances();
  if (tx.since && tx.received) {
    tx.arrivalEvent = await findArrival(tx).catch(() => undefined); // only for the link
    save();
    render();
  }
}

// ---- Wallet

/** Loads both chains side by side and shows each as soon as it is in. */
async function refreshBalances() {
  if (!account) return;
  const { address } = account;
  await Promise.all(Object.keys(CHAINS).map(async (chain) => {
    const [found, error] = await balances(chain, address).then((value) => [value], (reason) => [undefined, reason.message]);
    if (address !== account?.address) return;
    const first = found && !held[chain];
    offline[chain] = error;
    if (found) held[chain] = found;
    const back = STEPS[2];
    if (first && chain === 'hy' && found[back.coin] < ASSETS[back.coin].small) back.coin = back.choices.find((symbol) => found[symbol] >= ASSETS[symbol].small) ?? back.coin;
    if (first && chain === step.from) requote(0);
    else render();
  }));
}

async function useWallet(wallet, preferred) {
  failure = '';
  try {
    const { accounts, signer } = await window.injectedWeb3[wallet].enable('HollarHop');
    const usable = (await accounts.get()).filter(({ type, address }) => type !== 'ethereum' && !address.startsWith('0x'));
    if (!usable.length) throw new Error(`${wallet} shared no Polkadot account with this page.`);
    const chosen = usable.find((a) => a.address === preferred) ?? (usable.length === 1 ? usable[0]
      : await pick('Choose an account', usable.map((a) => ({ value: a, label: a.name ?? 'Account', note: brief(polkadotAddress(a.address)) }))));
    if (!chosen) return;
    account = { address: chosen.address, name: chosen.name ?? 'Account', wallet, signer };
    localStorage.setItem('wallet', JSON.stringify({ wallet, address: chosen.address }));
    held = {};
    offline = {};
    requote();
    await refreshBalances();
  } catch (error) {
    failure = error.message;
    render();
  }
}

async function chooseWallet() {
  const wallets = Object.keys(window.injectedWeb3 ?? {});
  const wallet = wallets.length === 1 ? wallets[0] : await pick('Choose a wallet', wallets.map((name) => ({ value: name, label: name })));
  if (wallet) await useWallet(wallet);
}

$('#account').onclick = async () => {
  const action = await pick(account.name, [
    { value: 'account', label: 'Change account', note: account.wallet },
    ...(Object.keys(window.injectedWeb3).length > 1 ? [{ value: 'wallet', label: 'Change wallet' }] : []),
    { value: 'disconnect', label: 'Disconnect' },
  ]);
  if (action === 'account') await useWallet(account.wallet);
  if (action === 'wallet') await chooseWallet();
  if (action === 'disconnect') {
    account = undefined;
    held = {};
    localStorage.removeItem('wallet');
    requote();
  }
};

// ---- Page

function openStep(next) {
  step = next;
  if (step !== TRIP) lastStep = step;
  localStorage.setItem('mode', step === TRIP ? 'trip' : 'steps');
  receipt = undefined;
  failure = '';
  $('#amount').value = step.amount;
  requote(0);
}

$('#modes').append(...[['One click', () => TRIP], ['Step by step', () => lastStep]].map(([label, target]) =>
  el('button', { onclick: () => openStep(target()) }, label)));
$('#tabs').append(...STEPS.map((s, i) => el('button', { onclick: () => openStep(s) }, el('span', {}, `Step ${i + 1}`), el('b', {}, s.title))));
$('#amount').oninput = () => {
  step.amount = $('#amount').value;
  step.done = false;
  failure = '';
  requote();
};
$('#slippage').oninput = () => requote();
$('#small').onchange = renderBalances;
$('#max').onclick = () => {
  const input = inputOf(step);
  $('#amount').value = format(held[step.from][input], ASSETS[input].decimals);
  $('#amount').oninput();
};

async function chooseCoin() {
  // A transfer offers only the coins that are there to send.
  const options = step.choices.filter((symbol) => step.isSwap || held[step.from]?.[symbol] >= ASSETS[symbol].small);
  const symbol = await pick(step.isSwap ? 'Receive' : 'Send', options.map((value) => ({
    value, label: value, image: logo(value, step.from), note: held[step.from] ? short(held[step.from][value], ASSETS[value].decimals) : '',
  })));
  if (!symbol || symbol === step.coin) return;
  step.coin = symbol;
  if (!step.isSwap) step.amount = $('#amount').value = '';
  requote(0);
}

function coinButton(symbol, chain, selectable) {
  const content = [logo(symbol, chain), symbol];
  return selectable
    ? el('button', { className: 'pill coin menu', onclick: chooseCoin, disabled: Boolean(approving), ariaLabel: `${symbol}, change coin` }, ...content)
    : el('span', { className: 'pill coin' }, ...content);
}

function setValue(node, text) {
  node.classList.toggle('long', text.length > 11 && text.length <= 17);
  node.classList.toggle('longer', text.length > 17);
}

/** The one main button always says what is next, or what is missing. */
function nextAction() {
  const { q, error, loading } = quoted;
  const input = inputOf(step);
  const wait = (label) => ({ label });
  const busy = (label) => ({ label, busy: true });
  if (approving) return busy('Approve in your wallet');
  if (!account) return Object.keys(window.injectedWeb3 ?? {}).length ? { label: 'Connect wallet', run: chooseWallet } : wait('No wallet extension found');
  if (!step.amount.trim()) return wait('Enter an amount');
  const amount = parse(step.amount, input);
  if (!amount) return wait('Enter a valid amount');
  if (!held[step.from]) return busy('Loading your balance');
  if (amount > held[step.from][input]) return wait(`Not enough ${input}`);
  const checking = step.isSwap ? 'Getting the price' : 'Checking the transfer';
  if (loading) return busy(checking);
  if (error) return { label: 'Check again', run: () => requote(0) };
  if (!q) return busy(checking);
  const tx = blocker(q);
  if (tx) return busy(tx.stage === 1 ? 'Waiting for your last transaction' : `Waiting for ${tx.output} on ${CHAINS[tx.to].name}`);
  return { label: step.isSwap ? `Swap ${show(q.amount, q.input)} for ${q.output}` : `Send ${show(q.amount, q.input)} to ${CHAINS[q.to].name}`, run: send };
}

function warnings({ swap }) {
  if (!swap) return '';
  return [
    swap.impact > 1 && `Your swap's size moves the price by ${swap.impact.toFixed(2)}%. Smaller swaps get a better rate.`,
    swap.slippage < swap.recommended && `Slippage is below the recommended ${swap.recommended}%, so the swap is more likely to fail. A failed swap costs only the fee.`,
    swap.slippage > swap.recommended && `Slippage is above the recommended ${swap.recommended}%, so the swap can go through at a worse price.`,
  ].filter(Boolean).join(' ');
}

function render() {
  const { q, error, loading } = quoted;
  const { from, to, isSwap, coin } = step;
  const input = inputOf(step);
  const busy = Boolean(approving);

  $('#account').hidden = !account;
  if (account) $('#account span').textContent = `${brief(polkadotAddress(account.address))} · ${account.name}`;
  $('#account').disabled = busy;
  const trip = step === TRIP;
  [...$('#modes').children].forEach((mode, i) => mode.setAttribute('aria-pressed', String(trip === (i === 0))));
  $('#mode-note').textContent = trip ? 'One approval for the whole trip.' : 'You approve each step.';
  $('#tabs').hidden = trip;
  $('#route').hidden = !trip;
  STEPS.forEach((s, i) => {
    const tab = $('#tabs').children[i];
    tab.classList.toggle('done', s.done);
    $('span', tab).textContent = s.done ? 'Done ✓' : `Step ${i + 1}`;
    if (s === step) tab.setAttribute('aria-current', 'step');
    else tab.removeAttribute('aria-current');
  });

  $('#from-label').textContent = isSwap ? 'You swap' : 'You send';
  $('#to-label').textContent = 'You receive';
  $('#from-coin').replaceChildren(coinButton(input, from, !isSwap && step.choices.length > 1));
  $('#to-coin').replaceChildren(coinButton(coin, to, isSwap));
  $('#from-chain').textContent = `on ${CHAINS[from].name}`;
  for (const [id, chain, symbol] of [['#from-balance', from, input], ['#to-balance', to, coin]]) {
    const balance = held[chain]?.[symbol];
    const loadingBalance = account && !held[chain];
    $(id).textContent = held[chain] ? `Balance ${short(balance, ASSETS[symbol].decimals)}` : loadingBalance ? 'Balance 0.0000' : '';
    $(id).title = held[chain] ? exact(balance, symbol) : '';
    $(id).classList.toggle('skeleton', Boolean(loadingBalance));
  }
  $('#amount').disabled = $('#slippage').disabled = busy;
  $('#max').disabled = busy || !held[from];
  setValue($('#amount'), $('#amount').value);

  const receive = $('#receive');
  receive.textContent = q ? short(q.expected, ASSETS[q.output].decimals) : loading ? '0.0000' : '0';
  receive.classList.toggle('skeleton', Boolean(loading));
  receive.title = q ? exact(q.expected, q.output) : '';
  receive.classList.toggle('empty', !q);
  setValue(receive, receive.textContent);
  $('#to-chain').textContent = !q ? `on ${CHAINS[to].name}`
    : q.swap ? `${trip ? 'on Asset Hub · ' : ''}at least ${short(q.swap.minimum, ASSETS[coin].decimals)} · price impact ${q.swap.impact.toFixed(2)}%`
    : `on ${CHAINS[to].name}, after its arrival fee`;

  $('#info').hidden = !isSwap && !q;
  $('#slippage-row').hidden = !isSwap;
  $('#rate').textContent = '';
  $('#fee').textContent = '';
  $('#details').replaceChildren();
  if (q) {
    const { fee } = CHAINS[from];
    const cost = `${short(q.fee, fee.decimals)} ${fee.symbol}`;
    const units = (value, symbol) => Number(format(value, ASSETS[symbol].decimals));
    if (q.swap) $('#rate').textContent = `1 HOLLAR = ${(units(q.expected, coin) / units(q.amount, input)).toPrecision(6)} ${coin}`;
    $('#fee').textContent = trip ? `Fees ${show(q.swap.cost, 'HOLLAR')} + ${cost}` : `Fee ${cost}`;
    fillTable($('#details'), [
      ...(q.swap ? [
        ['Slippage used', `${q.swap.slippage}% (recommended ${q.swap.recommended}%)`],
        ['Worst recent drop', `${q.swap.drop.toFixed(3)}% in 50 seconds, last 10 minutes`],
        ['Below the minimum', trip ? 'Swap stops, your HOLLAR comes back to Asset Hub' : 'Swap fails, you keep your HOLLAR'],
        ...(trip ? [['Cost on Hydration', `${show(q.swap.cost, 'HOLLAR')}, taken before the swap`]] : []),
        ['Route', q.swap.route.join(', ')],
      ] : [['Minimum', 'Not enforced for transfers']]),
      ['You pay', exact(q.amount, input)],
      ...(q.feeAsset ? [['Fee paid in', `Hydration asset ${q.feeAsset}`]] : []),
      ['Recipient', polkadotAddress(q.who)],
    ]);
  }

  const message = $('#message');
  // Balances are retried until they are in, so this needs no button.
  const unreachable = [offline.ah, offline.hy].filter(Boolean).map((reason) => `${reason} Retrying.`).join(' ');
  message.textContent = failure || error || unreachable || (q ? warnings(q) : '');
  message.className = failure || error ? 'bad' : 'warn';
  const { label, run, busy: working } = nextAction();
  Object.assign($('#go'), { textContent: label, disabled: !run, onclick: run, className: working ? 'busy' : '' });
  $('#form').hidden = Boolean(receipt);
  $('#receipt').hidden = !receipt;
  if (receipt) renderReceipt(receipt);
  renderActivity();
  renderBalances();
}

const outside = (href, label) => el('a', { href, target: '_blank', rel: 'noreferrer' }, label);
function stages(tx) {
  // Each stage of a round trip links to where it can be checked.
  const list = isTrip(tx) ? [['Approved'], ['Left Asset Hub', CHAINS.ah.explorer + tx.hash], ['Swapped on Hydration', tx.swapEvent && CHAINS.hy.explorer.replace('extrinsic', 'swap') + tx.swapEvent.replace('-', '-e')], ['Back on Asset Hub', tx.arrivalEvent && CHAINS.ah.explorer.replace('extrinsic', 'event') + tx.arrivalEvent]]
    : STAGES.map((name) => [name]);
  const reached = tx.stage === 3 ? list.length : tx.stage + (tx.stage === 2 && tx.swapEvent ? 1 : 0);
  return el('ol', { className: 'stages' }, ...list.map(([name, link], i) => (i < reached
    ? el('li', { className: 'past' }, link ? outside(link, name) : name, ' ✓')
    : el('li', { className: i === reached ? 'now' : '' }, name))));
}
const explorerLink = (tx) => (tx.hash && (tx.error || (tx.stage > 1 && !isTrip(tx)))
  ? outside(CHAINS[tx.from].explorer + tx.hash, 'Explorer') : '');
const isSlow = (tx) => !tx.error && tx.stage === 1 && Date.now() - tx.started > SLOW;

/** One transaction from the wallet's question to its result. It stays until the user picks what is next. */
function renderReceipt(shown) {
  const { tx, step: sent, amount } = shown;
  const state = [tx.stage, tx.swapEvent, tx.arrivalEvent, tx.error, isSlow(tx)].join();
  if (shown.state === state) return; // keeps the focus and lets screen readers hear only real changes
  shown.state = state;
  const [from, to] = [CHAINS[tx.from].name, CHAINS[tx.to].name];
  const received = tx.received && show(BigInt(tx.received), tx.output);
  const trip = isTrip(tx);
  const [title, text] = tx.returned ? ['Not swapped. Your HOLLAR is back', tx.error]
    : tx.error ? [tx.hash ? 'Please check this one' : 'Nothing was sent', tx.error]
    : isSlow(tx) ? [`Still waiting for ${from}`, `This happens when the network is busy. If ${from} does not confirm it within about 3 minutes, it expires and you keep your ${tx.input}.`]
    : [
      ['Approve in your wallet', `${trip ? 'One approval covers the whole trip.' : 'Check that the amounts match, then approve.'} Nothing is sent before that.`],
      [`Sent. Waiting for ${from} to confirm`, 'Usually takes under a minute. You do not have to wait here.'],
      trip ? [tx.swapEvent ? `Swapped. Your ${tx.output} is coming back` : 'On its way to Hydration for the swap', 'No more approvals are needed. You do not have to wait here.'] : [`Confirmed. Your ${tx.output} is on its way`, `It is arriving on ${to}. You do not have to wait here.`],
      [`${received} received`, `It is in your account on ${to}.`],
    ][tx.stage];
  const heading = $('#receipt h2');
  heading.textContent = title;
  heading.className = tx.error && !tx.returned ? 'bad' : '';
  $('#receipt p').textContent = text;
  $('#receipt .progress').replaceChildren(tx.error ? '' : stages(tx));
  fillTable($('#receipt table'), [
    [sent.isSwap ? 'You swap' : 'You send', `${tx.paid} on ${from}`],
    ...(received ? [['You received', received], ['Time', `${tx.seconds} s`]]
      : tx.returned ? [['You got back', show(BigInt(tx.returned), 'HOLLAR')]]
      : [['You receive', `about ${show(BigInt(tx.expected), tx.output)}`], ...(tx.least ? [['At least', tx.least]] : [])]),
    ...(explorerLink(tx) ? [['Details', explorerLink(tx)]] : []),
  ]);
  const next = sent === TRIP ? undefined : STEPS[STEPS.indexOf(sent) + 1];
  const again = el('button', { onclick: () => openStep(sent) }, 'Start another transaction');
  const main = received && next ? el('button', { className: 'main', onclick: () => {
    if (!next.isSwap) next.coin = tx.output;
    next.done = false;
    next.amount = format(BigInt(tx.received), ASSETS[tx.output].decimals);
    openStep(next);
  } }, `Next: ${next.title}`)
    : tx.returned || (tx.error && !tx.hash) ? el('button', { className: 'main', onclick: () => {
      sent.amount = tx.returned ? format(BigInt(tx.returned), ASSETS.HOLLAR.decimals) : amount;
      openStep(sent);
    } }, 'Try again') : '';
  $('#receipt .actions').replaceChildren(...(tx.stage ? [main, tx.error && !tx.hash ? '' : again] : []));
}

function renderActivity() {
  // The one on the receipt joins the list when the receipt closes, so its status is never shown twice.
  const rows = [...(approving ? [approving] : []), ...activity].filter((tx) => tx !== receipt?.tx).slice(0, 6);
  $('#activity').hidden = !rows.length;
  $('#activity ul').replaceChildren(...rows.map((tx) => {
    const link = explorerLink(tx);
    const done = tx.stage === 3;
    const row = el('li', {},
      el('div', { className: 'row' }, el('span', {}, tx.title), link),
      done ? el('div', { className: 'dim' }, `Received ${show(BigInt(tx.received), tx.output)} in ${tx.seconds} s`) : '',
      tx.error ? el('div', { className: tx.returned ? 'dim' : 'bad' }, tx.error) : '',
      isSlow(tx) ? el('div', { className: 'warn' }, `Taking longer than usual, so it is being sent again. If it is not in a block within about 3 minutes it expires, and your ${tx.input ?? 'coins'} will not have moved.`) : '');
    if (!tx.error && (!done || isTrip(tx))) row.append(stages(tx));
    return row;
  }));
}

function renderBalances() {
  $('#balances').hidden = !held.ah || !held.hy;
  if ($('#balances').hidden) return;
  const all = $('#small').checked;
  fillTable($('#balances tbody'), Object.entries(ASSETS)
    .filter(([symbol, { small }]) => all || held.ah[symbol] >= small || held.hy[symbol] >= small)
    .map(([symbol, { decimals, small }]) => [
      [icon(symbol), symbol],
      ...[held.ah, held.hy].map((chain) => el('span', { title: exact(chain[symbol], symbol) },
        all || chain[symbol] >= small ? short(chain[symbol], decimals) : '–')),
    ]));
}

/** Reconnects the wallet used last time. */
async function restoreWallet() {
  const saved = JSON.parse(localStorage.getItem('wallet') ?? 'null');
  if (saved && window.injectedWeb3?.[saved.wallet]) await useWallet(saved.wallet, saved.address);
}

/** Refreshes balances every 20 seconds while the page is visible, or every 3 while a chain cannot be reached. */
async function keepFresh() {
  for (let seconds = 3; ; seconds += 3) {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    if (!document.hidden && (offline.ah || offline.hy || seconds >= 20)) {
      await refreshBalances();
      seconds = 0;
    }
  }
}

// Counts a visit. An image instead of GoatCounter's script, so no outside code runs on this page.
if (location.protocol === 'https:') new Image().src = `https://baruchf.goatcounter.com/count?p=/hollar-bridge&rnd=${Date.now()}`;

render();
unfinished().forEach((tx) => track(tx).then(() => requote(0)));
keepFresh();
// Balances first. A locked wallet can keep us waiting, so not for long.
await Promise.race([restoreWallet(), new Promise((resolve) => setTimeout(resolve, 2000))]);
// Prepares for the first quote. If this fails, the quote tries again.
for (const chain of ['hy', 'ah']) await open(chain).catch(() => {});
