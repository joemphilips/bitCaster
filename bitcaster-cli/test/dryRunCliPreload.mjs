// Record every network request from a CLI child process.
// Answer daemon RPCs so that a command that ignores --dry-run completes its real action.
import { appendFileSync } from 'node:fs'

const log = (entry) =>
  appendFileSync(process.env.BITCASTER_TEST_FETCH_LOG, `${JSON.stringify(entry)}\n`)

const daemonResults = {
  'wallet.balance': {
    outcomePositions: ['Yes', 'No'].map((outcomeSetId) => ({ conditionId: 'cond', outcomeSetId })),
  },
  'wallet.consolidatePreview': { status: 'planned', convertFeeMsat: 1, collateralReturnedMsat: 12 },
  'market.funding.quote': {
    grossFundingMsat: 8_000,
    sendPreparationFeeMsat: 2,
    estimatedRecipientReceiveFeeMsat: 0,
    totalWalletDebitMsat: 8_002,
    netFundingMsat: 8_000,
  },
  'market.funding.head': null,
  'market.fund': {
    deliveryId: 'delivery-1',
    transferId: '00000000-0000-4000-8000-000000000001',
    state: 'credited',
  },
}

daemonResults['wallet.consolidateAllPreview'] = [
  {
    marketId: 'cond-Yes',
    response: { ok: true, result: daemonResults['wallet.consolidatePreview'] },
  },
]

globalThis.fetch = async (input, init) => {
  const url = new URL(String(input))
  if (url.pathname !== '/rpc') {
    log({ url: url.href, httpMethod: init?.method ?? 'GET' })
    const botFundingCapMsat = process.env.BITCASTER_TEST_FUNDING_CAP
    if (url.pathname === '/api/v1/markets/query' && botFundingCapMsat) {
      return Response.json({
        markets: [{ conditionId: url.searchParams.get('ids'), botFundingCapMsat }],
        nextCursor: null,
      })
    }
    throw new TypeError('fetch failed')
  }
  const command = JSON.parse(String(init?.body ?? 'null'))
  log({ url: url.href, method: command.method })
  if (command.method === 'wallet.positions') {
    const market = command.params?.offline
      ? null
      : { closed: true, result: 'winner', claimableAmountMsat: 2 }
    return Response.json({ ok: true, result: { positions: [{ market }] } })
  }
  const result = Object.hasOwn(daemonResults, command.method)
    ? daemonResults[command.method]
    : { method: command.method }
  return new Response(JSON.stringify({ ok: true, result }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

// Relay traffic uses the global WebSocket. Record and refuse every connection.
globalThis.WebSocket = class {
  constructor(url) {
    log({ websocket: String(url) })
    throw new Error('Unexpected WebSocket connection in the dry-run fixture')
  }
}
