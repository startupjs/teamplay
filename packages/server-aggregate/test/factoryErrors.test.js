import assert from 'node:assert/strict'
import test from 'node:test'

import serverAggregate, { FACTORY_ERROR_MESSAGE, PublicAggregationError } from '../server.js'
import { ACCESS_ERROR_CODES } from '../constants.js'

// A query factory's error reaches the client only when the factory meant it
// to: a PublicAggregationError, or a string it returns. Any other error (a
// database driver's, a bug's) may hold query values or internals: the client
// gets a generic message, the server log a category and a fingerprint.

const SECRET = 'alice@example.com'

test('an internal factory error reaches the client as the generic message, and is logged without its text', async t => {
  const logged = t.mock.method(console, 'error', () => {})
  const { backend, runQuery } = setup()
  backend.addAggregate('courses', 'byEmail', () => {
    throw new Error(`E11000 duplicate key error dup key: { email: "${SECRET}" }`)
  })

  await assert.rejects(runQuery(clientRequest({ $aggregationName: 'byEmail', $params: {} })), error => {
    assert.equal(error.code, ACCESS_ERROR_CODES.ERR_ACCESS_IN_SERVER_QUERY)
    assert.equal(error.message, FACTORY_ERROR_MESSAGE)
    return true
  })
  assert.equal(logged.mock.callCount(), 1)
  const [label, details] = logged.mock.calls[0].arguments
  assert.equal(label, '[server-aggregate] query factory failed')
  assert.equal(details.category, 'Error')
  assert.match(details.fingerprint, /^[0-9a-f]{1,8}$/)
  assert.doesNotMatch(JSON.stringify(logged.mock.calls[0].arguments), new RegExp(SECRET))
})

test('the log tells TypeError and RangeError apart, and the same stack gives the same fingerprint', async t => {
  const logged = t.mock.method(console, 'error', () => {})
  const { backend, runQuery } = setup()
  const typeError = new TypeError('Cannot read properties of undefined')
  backend.addAggregate('courses', 'broken', () => { throw typeError })
  backend.addAggregate('courses', 'outOfRange', () => { throw new RangeError('Invalid array length') })

  for (let i = 0; i < 2; i++) await assert.rejects(runQuery(clientRequest({ $aggregationName: 'broken', $params: {} })))
  await assert.rejects(runQuery(clientRequest({ $aggregationName: 'outOfRange', $params: {} })))

  const details = logged.mock.calls.map(call => call.arguments[1])
  assert.deepEqual(details.map(detail => detail.category), ['TypeError', 'TypeError', 'RangeError'])
  assert.equal(details[0].fingerprint, details[1].fingerprint)
})

test('a PublicAggregationError reaches the client with its message, and is not logged', async t => {
  const logged = t.mock.method(console, 'error', () => {})
  const { backend, runQuery } = setup()
  backend.addAggregate('courses', 'members', () => {
    throw new PublicAggregationError('Only members of this course can see it')
  })

  await assert.rejects(runQuery(clientRequest({ $aggregationName: 'members', $params: {} })), error => {
    assert.equal(error.code, ACCESS_ERROR_CODES.ERR_ACCESS_IN_SERVER_QUERY)
    assert.equal(error.message, 'Only members of this course can see it')
    return true
  })
  assert.equal(logged.mock.callCount(), 0)
})

test('a string the factory returns still reaches the client as its message', async () => {
  const { backend, runQuery } = setup()
  backend.addAggregate('courses', 'denied', () => 'Access denied')

  await assert.rejects(runQuery(clientRequest({ $aggregationName: 'denied', $params: {} })), error => {
    assert.equal(error.message, 'Access denied')
    return true
  })
})

test('a factory that succeeds is unchanged', async () => {
  const { backend, runQuery } = setup()
  backend.addAggregate('courses', 'all', () => [{ $match: {} }])
  const request = clientRequest({ $aggregationName: 'all', $params: {} })

  await runQuery(request)

  assert.deepEqual(request.query, { $aggregate: [{ $match: {} }] })
})

function setup (options) {
  let queryMiddleware
  const backend = {
    use (action, middleware) {
      if (action === 'query') queryMiddleware = middleware
    }
  }
  serverAggregate(backend, options)
  return {
    backend,
    runQuery (request) {
      return new Promise((resolve, reject) => {
        queryMiddleware(request, error => error ? reject(error) : resolve())
      })
    }
  }
}

function clientRequest (query) {
  return {
    collection: 'courses',
    query,
    options: {},
    agent: {
      connectSession: { userId: 'session-user' },
      stream: { isServer: false }
    }
  }
}
