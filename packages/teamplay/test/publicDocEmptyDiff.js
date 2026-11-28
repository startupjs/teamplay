import { afterEach, before, describe, it } from 'mocha'
import { strict as assert } from 'node:assert'
import { $, sub, unsub } from '../src/index.ts'
import connect from '../src/connect/test.js'
import { getConnection } from '../src/orm/connection.ts'
import { docSubscriptions } from '../src/orm/Doc.js'
import { querySubscriptions } from '../src/orm/Query.js'
import { assertDocSubscriptionsConsistent, assertQuerySubscriptionsConsistent } from './_subscriptionAssertions.js'

before(connect)

// A write whose diff is empty (a set, assign, add or del that changes nothing)
// submits no op: ShareDB would otherwise commit, store and publish the empty
// op as a new version of the doc, and send it to every subscriber.
describe('a public doc write that changes nothing', () => {
  const collection = 'emptyDiffDocs'
  const DOC = { a: 1, b: { c: [1, 2], d: 'x' } }
  const owned = []
  const commits = []
  let backend

  before(() => {
    backend = getConnection().agent.backend
    backend.use('commit', (request, next) => {
      if (request.collection === collection) commits.push(request.op.op || 'create')
      next()
    })
  })

  afterEach(async () => {
    for (const $signal of owned.splice(0).reverse()) await unsub($signal)
    await querySubscriptions.flushPendingDestroys()
    await docSubscriptions.flushPendingDestroys()
    assertDocSubscriptionsConsistent(docSubscriptions)
    assertQuerySubscriptionsConsistent(querySubscriptions)
  })

  let counter = 0
  const nextId = () => `emptyDiff_${Date.now()}_${++counter}`
  const callback = fn => new Promise((resolve, reject) => fn(err => err ? reject(err) : resolve()))

  async function subscribed (id) {
    const $doc = await sub($[collection][id])
    owned.push($doc)
    return $doc
  }

  async function created (id) {
    const $doc = await subscribed(id)
    await $doc.set(DOC)
    commits.length = 0
    return $doc
  }

  it('commits no op for a set, assign or add of the values the doc already has', async () => {
    const id = nextId()
    const $doc = await created(id)
    const version = getConnection().get(collection, id).version

    await $doc.set(DOC)
    await $doc.b.set({ c: [1, 2], d: 'x' })
    await $doc.assign({ a: 1, b: { c: [1, 2], d: 'x' } })
    await $doc.a.set(1)
    await $[collection].add({ id, ...DOC })

    assert.deepEqual(commits, [])
    assert.equal(getConnection().get(collection, id).version, version)
    assert.deepEqual({ a: $doc.a.get(), b: $doc.b.get() }, DOC)
  })

  it('commits no op for a del of a field that is not there', async () => {
    const id = nextId()
    const $doc = await created(id)
    const version = getConnection().get(collection, id).version

    await $doc.missing.del()
    await $doc.b.missing.del()

    assert.deepEqual(commits, [])
    assert.equal(getConnection().get(collection, id).version, version)
    assert.deepEqual({ a: $doc.a.get(), b: $doc.b.get() }, DOC)
  })

  it('still commits the op of a write that changes something', async () => {
    const $doc = await created(nextId())

    await $doc.a.set(2)
    await $doc.b.d.set('y')

    assert.equal(commits.length, 2)
    assert.deepEqual($doc.b.get(), { c: [1, 2], d: 'y' })
  })

  it('resolves only after the doc\'s earlier writes are acknowledged', async () => {
    const id = nextId()
    const $doc = await created(id)
    const shareDoc = getConnection().get(collection, id)

    const changed = $doc.a.set(5)
    assert.equal(shareDoc.hasPending(), true)
    // the same value again: no op of its own, resolved once the change above is acknowledged
    await $doc.a.set(5)
    assert.equal(shareDoc.hasPending(), false)
    await changed
    assert.deepEqual(commits, [[{ p: ['a'], od: 1, oi: 5 }]])
  })

  it('settles when the doc\'s pending create loses a race and is rolled back', async () => {
    const id = nextId()
    let release
    const held = new Promise(resolve => {
      backend.use('submit', (request, next) => {
        if (request.collection !== collection || request.id !== id || !request.op.create || release) return next()
        release = next
        resolve()
      })
    })
    const other = backend.connect()
    const $doc = await subscribed(id)

    // this client's create is held on the server until another client has created the same doc
    const create = $[collection].add({ id, a: 1 })
    await held
    // the same value as the pending create: no op of its own, it waits for the create
    const same = $doc.a.set(1)
    await callback(done => other.get(collection, id).create({ a: 2 }, done))
    release()

    await assert.rejects(create, { code: 'ERR_DOC_ALREADY_CREATED' })
    // the create is rolled back: the write must not wait for ever on a doc with nothing pending
    await same
    other.close()
  })
})
