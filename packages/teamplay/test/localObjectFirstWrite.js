import { afterEach, describe, it } from 'mocha'
import { strict as assert } from 'node:assert'
import { raw } from '@nx-js/observer-util'
import { getRootSignal, reaction } from '../src/index.ts'
import { __resetBatchSchedulerForTests } from '../src/orm/batchScheduler.js'
import { __resetRootContextsForTests } from '../src/orm/rootContext.ts'

// An object-valued local signal written for the first time inside a reaction
// (a component's render creating `$({ ... })`, for example) must not queue that
// same reaction. The write read the new key through the observable proxy to
// diff against it, which subscribed the running reaction, and the write right
// after queued it: the component rendered itself again.
describe('a first write of an object to an empty key', () => {
  let rootCounter = 0
  const createRoot = () => getRootSignal({ rootId: `localObjectFirstWrite-${++rootCounter}` })

  afterEach(() => {
    __resetBatchSchedulerForTests()
    __resetRootContextsForTests()
  })

  const settle = () => new Promise(resolve => setTimeout(resolve, 20))

  // runs fn once as a reaction and counts how often it is queued again
  function runCounted (fn) {
    let scheduled = 0
    const handle = reaction(fn, { scheduler: () => { scheduled += 1 } })
    return { handle, scheduled: () => scheduled }
  }

  for (const [name, value] of [
    ['an object', { target: null }],
    ['an empty object', {}],
    ['an array', [1, { a: 2 }]]
  ]) {
    it(`does not queue the reaction that creates ${name}-valued $()`, async () => {
      const $root = createRoot()
      let $value
      const { handle, scheduled } = runCounted(() => { $value = $root(structuredClone(value)) })
      await settle()
      assert.equal(scheduled(), 0)
      assert.deepEqual($value.get(), value)
      handle.dispose()
    })
  }

  it('does not queue the reaction that creates a primitive-valued $() either', async () => {
    const $root = createRoot()
    const { handle, scheduled } = runCounted(() => { $root(false); $root(0); $root('x') })
    await settle()
    assert.equal(scheduled(), 0)
    handle.dispose()
  })

  it('still re-runs a reaction that read the key before the write', async () => {
    const $root = createRoot()
    const $node = $root._firstWrite.readBefore
    const { handle, scheduled } = runCounted(() => { $node.get() })
    await $node.set({ a: 1 })
    await settle()
    assert.equal(scheduled(), 1)
    handle.dispose()
  })

  it('still updates an existing object in place, re-running only the changed keys\' readers', async () => {
    const $root = createRoot()
    const $node = $root._firstWrite.diff
    await $node.set({ a: 1, b: { c: 1 }, gone: true })
    const rawBefore = raw($node.get())
    const rawNestedBefore = raw($node.b.get())
    let aRuns = 0
    let cRuns = 0
    const aReaction = reaction(() => { $node.a.get(); aRuns += 1 })
    const cReaction = reaction(() => { $node.b.c.get(); cRuns += 1 })
    await settle()

    await $node.set({ a: 1, b: { c: 2 } })
    await settle()

    assert.deepEqual($node.get(), { a: 1, b: { c: 2 } })
    assert.equal(raw($node.get()), rawBefore)
    assert.equal(raw($node.b.get()), rawNestedBefore)
    assert.equal(aRuns, 1, 'an unchanged key does not re-run its readers')
    assert.equal(cRuns, 2, 'a changed nested key re-runs its readers')
    aReaction.dispose()
    cReaction.dispose()
  })

  it('still updates an existing array in place', async () => {
    const $root = createRoot()
    const $node = $root._firstWrite.array
    await $node.set([1, 2, 3])
    const rawBefore = raw($node.get())
    await $node.set([1, 5])
    assert.deepEqual($node.get(), [1, 5])
    assert.equal(raw($node.get()), rawBefore)
  })

  it('replaces a primitive with an object', async () => {
    const $root = createRoot()
    const $node = $root._firstWrite.primitive
    await $node.set(5)
    await $node.set({ a: 1 })
    assert.deepEqual($node.get(), { a: 1 })
  })
})
