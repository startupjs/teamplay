// Grouped writes (setEach(), setDiffDeep()) of a public document, and ops that
// reach it from outside, against a real (in-process) ShareDB backend.
//
// Observers see such a change once and whole. The batch that groups it ends
// when the change is applied locally: it does not hold the app's other
// reactions back until the server acknowledges the write.
import { it, describe, before, afterEach } from 'mocha'
import { strict as assert } from 'node:assert'
import { setImmediate } from 'node:timers/promises'
import { $, reaction, sub, unsub } from '../src/index.ts'
import { getConnection } from '../src/orm/connection.ts'
import { __getBatchSchedulerState } from '../src/orm/batchScheduler.js'
import { docSubscriptions } from '../src/orm/Doc.js'
import { getSubscriptionGcDelay, setSubscriptionGcDelay } from '../src/orm/subscriptionGcDelay.ts'
import connect from '../src/connect/test.js'

const collection = 'groupedPublicWrites'
let docCounter = 0

before(connect)

describe('grouped writes of a public document', () => {
  const cleanups = []

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
    assert.equal(__getBatchSchedulerState().batchDepth, 0, 'no batch is left open')
  })

  for (const [name, write] of Object.entries({
    setEach: $chat => $chat.setEach({ last: 'm2', at: 2 }),
    setDiffDeep: $chat => $chat.setDiffDeep({ last: 'm2', at: 2 })
  })) {
    it(`${name}() does not hold other reactions back until the server acknowledges it`, async () => {
      const $chat = await openDoc({ last: 'm1', at: 1 })
      const $panel = $('closed')
      const panel = watch(() => $panel.get())
      const chat = watch(() => `${$chat.last.get()} ${$chat.at.get()}`)
      const server = holdSubmits()

      let acknowledged = false
      const written = write($chat).then(() => { acknowledged = true })
      assert.deepEqual(chat, ['m1 1', 'm2 2'], 'the write shows at once, its fields together')
      $panel.set('open')
      assert.deepEqual(panel, ['closed', 'open'])
      await server.reached
      assert.equal(acknowledged, false)

      server.release()
      await written
      assert.deepEqual(chat, ['m1 1', 'm2 2'])
      const { last, at } = await readStored($chat)
      assert.deepEqual({ last, at }, { last: 'm2', at: 2 })
    })

    it(`${name}() rejects when the server refuses the write, and the document is as before`, async () => {
      const $chat = await openDoc({ last: 'm1', at: 1 })
      const chat = watch(() => `${$chat.last.get()} ${$chat.at.get()}`)
      refuseSubmits()

      await assert.rejects(write($chat), /refused/)
      await waitUntil(() => chat.length === 3, 'the write is taken back')
      assert.deepEqual(chat, ['m1 1', 'm2 2', 'm1 1'])
      const { last, at } = await readStored($chat)
      assert.deepEqual({ last, at }, { last: 'm1', at: 1 })
    })
  }

  it('setDiffDeep() shows a changed list together with the fields beside it', async () => {
    const $doc = await openDoc({ order: ['a', 'b'], names: { a: 'Ann', b: 'Bob' } })
    const shown = watch(() => $doc.order.get().map(id => $doc.names[id].get()).join())

    await $doc.setDiffDeep({ order: ['c', 'a', 'd'], names: { a: 'Ann', c: 'Cy', d: 'Di' } })

    assert.deepEqual(shown, ['Ann,Bob', 'Cy,Ann,Di'])
  })

  it('setDiffDeep() exchanges two lists read from the document itself', async () => {
    const $doc = await openDoc({ asked: ['a', 'b', 'c'], answered: ['x', 'y'] })
    const shown = watch(() => `${$doc.asked.get().join('')} ${$doc.answered.get().join('')}`)

    await $doc.setDiffDeep({ asked: $doc.answered.get(), answered: $doc.asked.get() })

    assert.deepEqual(shown, ['abc xy', 'xy abc'])
    const { asked, answered } = await readStored($doc)
    assert.deepEqual({ asked, answered }, { asked: ['x', 'y'], answered: ['a', 'b', 'c'] })
  })

  it('setDiffDeep() changes a list and keeps the previous one in another field', async () => {
    const $doc = await openDoc({ order: ['a', 'b', 'c'] })

    await $doc.setDiffDeep({ order: ['c', 'd'], orderBefore: $doc.order.get() })

    const { order, orderBefore } = await readStored($doc)
    assert.deepEqual({ order, orderBefore }, { order: ['c', 'd'], orderBefore: ['a', 'b', 'c'] })
  })

  // `after` is what ['a', 'b', 'c'] becomes, `result` is what the caller gets
  for (const [name, { write, after, result }] of Object.entries({
    push: { write: $list => $list.push('d'), after: ['a', 'b', 'c', 'd'], result: 4 },
    unshift: { write: $list => $list.unshift('d'), after: ['d', 'a', 'b', 'c'], result: 4 },
    insert: { write: $list => $list.insert(1, ['x', 'y']), after: ['a', 'x', 'y', 'b', 'c'], result: 5 },
    remove: { write: $list => $list.remove(0, 2), after: ['c'], result: ['a', 'b'] },
    move: { write: $list => $list.move(1, 0, 2), after: ['b', 'c', 'a'], result: ['b', 'c'] }
  })) {
    it(`${name}() changes the list of a loaded document synchronously`, async () => {
      const $doc = await openDoc({ order: ['a', 'b', 'c'] })

      const written = write($doc.order)

      assert.deepEqual([...$doc.order.get()], after)
      assert.deepEqual(await written, result)
      assert.deepEqual((await readStored($doc)).order, after)
    })

    it(`${name}() fetches a document the connection has let go before it changes the list`, async () => {
      const $doc = await openDoc({ order: ['a', 'b', 'c'] })
      const connection = getConnection()
      await callback(cb => connection.get(collection, $doc.getId()).destroy(cb))
      assert.equal(connection.get(collection, $doc.getId()).version, null)

      assert.deepEqual(await write($doc.order), result)

      assert.deepEqual([...$doc.order.get()], after)
      assert.deepEqual((await readStored($doc)).order, after)
    })

    it(`${name}() of a document that does not exist is refused`, async () => {
      await assert.rejects(write($[collection][`missing_${name}`].order), /non-existing doc/)
    })
  }

  it('two pushes in one tick each get an index of their own', async () => {
    const $doc = await openDoc({ order: ['a'] })

    const lengths = await Promise.all([$doc.order.push('b'), $doc.order.push('c')])

    assert.deepEqual(lengths, [2, 3])
    assert.deepEqual((await readStored($doc)).order, ['a', 'b', 'c'])
  })

  describe('ops from outside', () => {
    it('another client\'s op is seen whole: a changed string is never read half changed', async () => {
      const $doc = await openDoc({ step: 'lesson-stage-1', done: 0 })
      const shown = watch(() => `${$doc.step.get()} ${$doc.done.get()}`)

      await submitRemotely($doc, [
        { p: ['step', 13], sd: '1' },
        { p: ['step', 13], si: '3' },
        { p: ['done'], od: 0, oi: 1 }
      ])
      await waitUntil(() => $doc.done.get() === 1, 'the op arrives')

      assert.deepEqual(shown, ['lesson-stage-1 0', 'lesson-stage-3 1'])
    })

    it('an own string change the server refuses is taken back whole', async () => {
      const $doc = await openDoc({ step: 'lesson-stage-1' })
      const shown = watch(() => $doc.step.get())
      refuseSubmits()

      await assert.rejects($doc.step.set('lesson-stage-3'), /refused/)
      await waitUntil(() => shown.length === 3, 'the write is taken back')

      assert.deepEqual(shown, ['lesson-stage-1', 'lesson-stage-3', 'lesson-stage-1'])
    })

    it('a write made by an observer of the op is seen whole too', async () => {
      const $doc = await openDoc({ step: 'lesson-stage-1', seen: 'lesson-stage-1' })
      const seen = watch(() => $doc.seen.get())
      watch(() => {
        const step = $doc.step.get()
        if (step !== 'lesson-stage-1') $doc.seen.set(step)
        return step
      })

      await submitRemotely($doc, [{ p: ['step', 13], sd: '1' }, { p: ['step', 13], si: '3' }])
      await waitUntil(() => seen.length > 1, 'the observer wrote')

      assert.deepEqual(seen, ['lesson-stage-1', 'lesson-stage-3'])
      await callback(cb => getShareDoc($doc).whenNothingPending(cb))
      assert.equal((await readStored($doc)).seen, 'lesson-stage-3')
    })

    it('an op that fails half way leaves no batch open', async () => {
      const $doc = await openDoc({ step: 'lesson-stage-1' })
      const $panel = $('closed')
      const panel = watch(() => $panel.get())
      const shareDoc = getShareDoc($doc)
      let failed = false
      // ShareDB drops its copy and loads the document again
      shareDoc.once('op', () => {
        failed = true
        throw Error('a listener failed')
      })

      await submitRemotely($doc, [{ p: ['step', 13], sd: '1' }, { p: ['step', 13], si: '3' }])
      await waitUntil(() => failed && $doc.step.get() === 'lesson-stage-3', 'the document is loaded again')

      $panel.set('open')
      assert.deepEqual(panel, ['closed', 'open'])
    })

    it('a document subscribed again after its data was dropped is still changed whole', async () => {
      const $doc = await openDoc({ step: 'lesson-stage-1' })
      await unsub($doc)
      await docSubscriptions.flushPendingDestroys()
      await sub($doc)
      const shown = watch(() => $doc.step.get())

      await submitRemotely($doc, [{ p: ['step', 13], sd: '1' }, { p: ['step', 13], si: '3' }])
      await waitUntil(() => shown.length > 1, 'the op arrives')

      assert.deepEqual(shown, ['lesson-stage-1', 'lesson-stage-3'])
    })

    it('a document a query takes while ShareDB destroys it is still changed whole', async () => {
      const gcDelay = getSubscriptionGcDelay()
      cleanups.push(() => setSubscriptionGcDelay(gcDelay))
      setSubscriptionGcDelay(1000) // its destroy waits for flushPendingDestroys()
      const $doc = await openDoc({ step: 'lesson-stage-1' })
      const shareDoc = getShareDoc($doc)
      await unsub($doc)
      const { destroy } = shareDoc
      let taken = false
      shareDoc.destroy = function (cb) {
        delete shareDoc.destroy
        destroy.call(this, cb)
        docSubscriptions.retain($doc)
        taken = true
      }
      cleanups.push(() => docSubscriptions.release($doc))
      await docSubscriptions.flushPendingDestroys()
      assert.ok(taken)
      await sub($doc)
      assert.equal(getShareDoc($doc), shareDoc, 'ShareDB keeps the document')
      const shown = watch(() => $doc.step.get())

      await submitRemotely($doc, [{ p: ['step', 13], sd: '1' }, { p: ['step', 13], si: '3' }])
      await waitUntil(() => shown.length > 1, 'the op arrives')

      assert.deepEqual(shown, ['lesson-stage-1', 'lesson-stage-3'])
    })

    it('a whole-document replace and the field ops that come with it are seen together, and so is the next op', async () => {
      const $doc = await openDoc({ step: 'lesson-stage-1', done: 0 })
      const shown = watch(() => `${$doc.step.get()} ${$doc.done.get()}`)

      await submitRemotely($doc, [
        { p: [], od: { step: 'lesson-stage-1', done: 0 }, oi: { step: 'lesson-stage-2', done: 0 } },
        { p: ['step', 13], sd: '2' },
        { p: ['step', 13], si: '3' },
        { p: ['done'], od: 0, oi: 1 }
      ])
      await waitUntil(() => $doc.done.get() === 1, 'the op arrives')
      assert.deepEqual(shown, ['lesson-stage-1 0', 'lesson-stage-3 1'])

      await submitRemotely($doc, [{ p: ['step', 13], sd: '3' }, { p: ['step', 13], si: '4' }])
      await waitUntil(() => shown.length > 2, 'the next op arrives')
      assert.deepEqual(shown.slice(2), ['lesson-stage-4 1'])
    })
  })

  async function openDoc (data) {
    const id = `doc_${++docCounter}`
    const remoteDoc = getRemoteDoc(id)
    await callback(cb => remoteDoc.create(data, cb))
    const $doc = await sub($[collection][id])
    cleanups.push(async () => {
      await unsub($doc)
      await docSubscriptions.flushPendingDestroys()
    })
    return $doc
  }

  // every value `read` had, from the first on
  function watch (read) {
    const values = []
    const handle = reaction(() => { values.push(read()) })
    cleanups.push(() => handle.dispose())
    return values
  }

  // the server does not answer this client's writes before `release()`
  function holdSubmits () {
    let release
    let reach
    const released = new Promise(resolve => { release = resolve })
    const reached = new Promise(resolve => { reach = resolve })
    answerSubmits(next => {
      reach()
      released.then(() => next())
    })
    cleanups.push(release)
    return { reached, release }
  }

  function refuseSubmits () {
    answerSubmits(next => next(Error('refused')))
  }

  function answerSubmits (answer) {
    const { agent } = getConnection()
    const middleware = (request, next) => request.agent === agent ? answer(next) : next()
    agent.backend.use('submit', middleware)
    cleanups.push(() => {
      const list = agent.backend.middleware.submit
      list.splice(list.indexOf(middleware), 1)
    })
  }
})

let remoteConnection
function getRemoteDoc (id) {
  remoteConnection ??= getConnection().agent.backend.connect()
  return remoteConnection.get(collection, id)
}

function getShareDoc ($doc) {
  return getConnection().get(collection, $doc.getId())
}

async function submitRemotely ($doc, op) {
  const remoteDoc = getRemoteDoc($doc.getId())
  await callback(cb => remoteDoc.submitOp(op, cb))
}

// what the database holds
async function readStored ($doc) {
  const remoteDoc = getRemoteDoc($doc.getId())
  await callback(cb => remoteDoc.fetch(cb))
  return remoteDoc.data
}

function callback (fn) {
  return new Promise((resolve, reject) => {
    fn((err, result) => err ? reject(err) : resolve(result))
  })
}

// the backend runs in this process: everything settles in event loop turns
async function waitUntil (predicate, message) {
  for (let turn = 0; turn < 5000; turn++) {
    if (predicate()) return
    await setImmediate()
  }
  assert.fail(`never happened: ${message}`)
}
