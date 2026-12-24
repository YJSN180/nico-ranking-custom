// @vitest-environment node
import { createServer, type IncomingMessage, type Server } from 'node:http'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'

const { http } = createRequire(import.meta.url)('follow-redirects')

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No local port')
  return address.port
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()))
    server.closeAllConnections()
  })
}

describe('redirect sensitive header protection', () => {
  it.each(['same realm', 'different realm'])(
    '%s arrays strip custom sensitive headers across origins',
    async (realm) => {
      let received: IncomingMessage['headers'] = {}
      const destination = createServer((request, response) => {
        received = request.headers
        response.end('ok')
      })
      const redirect = createServer((_request, response) => {
        response.writeHead(302, {
          Location: `http://127.0.0.1:${destinationPort}/`,
        })
        response.end()
      })
      const destinationPort = await listen(destination)
      try {
        const redirectPort = await listen(redirect)
        const sensitiveHeaders =
          realm === 'same realm'
            ? ['X-Test-Private']
            : runInNewContext('["X-Test-Private"]')

        await new Promise<void>((resolve, reject) => {
          const request = http.get(
            {
              hostname: '127.0.0.1',
              port: redirectPort,
              path: '/',
              sensitiveHeaders,
              headers: {
                'X-Test-Private': 'synthetic-fixture',
                'X-Test-Public': 'retained',
              },
            },
            (response: IncomingMessage) => {
              response.resume()
              response.on('end', resolve)
              response.on('error', reject)
            },
          )
          request.on('error', reject)
          request.setTimeout(2000, () =>
            request.destroy(new Error('Local request timed out')),
          )
        })

        expect(received['x-test-private']).toBeUndefined()
        expect(received['x-test-public']).toBe('retained')
      } finally {
        await Promise.all([close(redirect), close(destination)])
      }
    },
  )
})
