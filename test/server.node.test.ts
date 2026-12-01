import {once} from 'node:events'
import {createServer} from 'node:http'

import {describe, expect, it} from 'vitest'

import {getResponseHandler} from './helpers/server'

describe('test server response timers', () => {
  it.each([
    {path: '/delay?delay=20', body: 'Hello future'},
    {path: '/slow-body?delay=20', body: 'partial…done'},
    {path: '/stall-after-initial', body: '.'.repeat(4095)},
    {
      path: '/stall-after-initial-gzip',
      body: '["harder","better","faster","stronger"]',
    },
    {path: '/drip', body: 'chunk'.repeat(9)},
  ])('finishes $path after the incoming request closes', async ({path, body}) => {
    const server = createServer(getResponseHandler())
    let requestClosedBeforeResponse = false
    server.on('request', (req, res) => {
      req.once('close', () => {
        requestClosedBeforeResponse = !res.writableFinished
      })
      req.resume()
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')

    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Expected a listening port')
      const response = await fetch(`http://127.0.0.1:${address.port}/req-test${path}`, {
        signal: AbortSignal.timeout(4000),
      })
      expect(await response.text()).toBe(body)
      expect(requestClosedBeforeResponse).toBe(true)
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
