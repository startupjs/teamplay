import { describe, it, afterEach } from 'mocha'
import { strict as assert } from 'node:assert'
import { raw } from '@nx-js/observer-util'
import setDiffDeep from '../src/utils/setDiffDeep.js'
import { getRootSignal, reaction } from '../src/index.ts'
import { __getBatchSchedulerState, __resetBatchSchedulerForTests } from '../src/orm/batchScheduler.js'
import { __resetRootContextsForTests } from '../src/orm/rootContext.ts'

let rootCounter = 0

function createRoot (suffix) {
  rootCounter += 1
  return getRootSignal({ rootId: `setDiffDeep-${suffix}-${rootCounter}` })
}

describe('setDiffDeep()', () => {
  it('updates plain nested objects in place when mutation is safe', () => {
    const existing = {
      item: {
        x: 1,
        y: 2
      },
      stale: true
    }
    const oldItemRef = existing.item

    const result = setDiffDeep(existing, {
      item: { x: 9 },
      fresh: true
    })

    assert.equal(result, existing)
    assert.equal(result.item, oldItemRef)
    assert.deepEqual(result, {
      item: { x: 9 },
      fresh: true
    })
  })

  it('treats react-like values as replace-only', () => {
    const reactLikeA = {
      $$typeof: Symbol.for('react.element'),
      type: 'div',
      props: { a: 1, b: 2 }
    }
    const reactLikeB = {
      $$typeof: Symbol.for('react.element'),
      type: 'span',
      props: { a: 9 }
    }

    const result = setDiffDeep(reactLikeA, reactLikeB)

    assert.equal(result, reactLikeB)
  })

  it('returns updated value when proxy rejects set trap', () => {
    const existing = new Proxy({ storeId: 'old' }, {
      set () {
        return false
      }
    })
    const updated = { storeId: 'new' }

    const result = setDiffDeep(existing, updated)

    assert.equal(result, updated)
  })

  it('returns updated value when proxy rejects delete trap', () => {
    const existing = new Proxy({ keep: 1, remove: 2 }, {
      deleteProperty () {
        return false
      }
    })
    const updated = { keep: 1 }

    const result = setDiffDeep(existing, updated)

    assert.equal(result, updated)
  })

  it('returns updated value when array proxy rejects writes', () => {
    const existing = new Proxy([1, 2], {
      set () {
        return false
      }
    })
    const updated = [3, 4]

    const result = setDiffDeep(existing, updated)

    assert.equal(result, updated)
  })

  it('shortens a plain array in place, dropping the slots past its new length', () => {
    const existing = ['a', 'b', 'c', 'd']

    const result = setDiffDeep(existing, ['x', 'b'])

    assert.equal(result, existing)
    assert.deepEqual(result, ['x', 'b'])
    assert.equal(2 in result, false)
  })

  it('returns updated value when an array proxy rejects deleting a dropped slot', () => {
    const deleted = []
    const existing = new Proxy([1, 2, 3], {
      deleteProperty (target, key) {
        deleted.push(key)
        return false
      }
    })
    const updated = [1]

    const result = setDiffDeep(existing, updated)

    assert.equal(result, updated)
    assert.deepEqual(deleted, ['2'], 'it stops at the first rejected slot, the last one')
  })

  it('returns updated value when an array proxy rejects the shorter length', () => {
    const existing = new Proxy([1, 2, 3], {
      set (target, key, value) {
        if (key === 'length') return false
        return Reflect.set(target, key, value)
      }
    })
    const updated = [1]

    const result = setDiffDeep(existing, updated)

    assert.equal(result, updated)
  })

  it('returns the same reference when both values are the same object', () => {
    const existing = { a: [1] }

    assert.equal(setDiffDeep(existing, existing), existing)
  })

  it('replaces a non-plain object instead of updating it in place', () => {
    const existing = new Date(0)
    const updated = new Date(1)

    assert.equal(setDiffDeep(existing, updated), updated)
    assert.equal(setDiffDeep({ a: 1 }, updated), updated)
  })

  it('returns updated value when an array proxy rejects a slot write', () => {
    const existing = new Proxy([1, 2], {
      set (target, key, value) {
        if (key === 'length') return Reflect.set(target, key, value)
        return false
      }
    })
    const updated = [3, 4]

    assert.equal(setDiffDeep(existing, updated), updated)
  })

  it('returns updated value when an array proxy throws, and closes the batch a shorter array opened', () => {
    __resetBatchSchedulerForTests()
    const existing = new Proxy([1, 2, 3], {
      deleteProperty () {
        throw Error('locked')
      }
    })
    const updated = [1]

    assert.equal(setDiffDeep(existing, updated), updated)
    assert.equal(__getBatchSchedulerState().batchDepth, 0)
  })

  it('returns updated value when an object proxy throws', () => {
    const existing = new Proxy({ a: 1 }, {
      set () {
        throw Error('locked')
      }
    })
    const updated = { a: 2 }

    assert.equal(setDiffDeep(existing, updated), updated)
  })

  describe('a shorter array in a signal', () => {
    afterEach(() => {
      __resetBatchSchedulerForTests()
      __resetRootContextsForTests()
    })

    function watch (handles, read) {
      const reads = []
      handles.push(reaction(() => { reads.push(read()) }))
      return reads
    }

    function stop (handles) {
      for (const handle of handles) handle.dispose()
    }

    it('runs the reader of a dropped slot again, which reads nothing there', async () => {
      const $root = createRoot('dropped')
      const handles = []
      await $root._list.set(['a', 'b', 'c', 'd'])
      const third = watch(handles, () => $root._list[2].get())
      const fourth = watch(handles, () => $root._list[3].get())

      await $root._list.set(['a', 'b'])
      stop(handles)

      assert.deepEqual($root._list.get(), ['a', 'b'])
      assert.deepEqual(third, ['c', undefined])
      assert.deepEqual(fourth, ['d', undefined])
    })

    it('runs the reader of a dropped slot of an array inside an object again', async () => {
      const $root = createRoot('nested')
      const handles = []
      await $root._doc.set({ title: 'Doc', ids: ['a', 'b'] })
      const listBefore = raw($root._doc.ids.get())
      const second = watch(handles, () => $root._doc.ids[1].get())

      await $root._doc.set({ title: 'Doc', ids: ['a'] })
      stop(handles)

      assert.equal(raw($root._doc.ids.get()), listBefore, 'the array is updated in place')
      assert.deepEqual(second, ['b', undefined])
    })

    it('keeps the slots it keeps: their readers do not run again, a length reader sees the new length', async () => {
      const $root = createRoot('kept')
      const handles = []
      await $root._list.set(['a', { name: 'b' }, 'c'])
      const listBefore = raw($root._list.get())
      const objectBefore = raw($root._list[1].get())
      const first = watch(handles, () => $root._list[0].get())
      const length = watch(handles, () => $root._list.get().length)

      await $root._list.set(['a', { name: 'b' }])
      assert.equal(raw($root._list.get()), listBefore, 'the same array')
      assert.equal(raw($root._list[1].get()), objectBefore, 'a kept object slot is the same object')
      assert.deepEqual(length, [3, 2])

      // growing it again fills the dropped slot
      await $root._list.set(['a', { name: 'b' }, 'd'])
      stop(handles)

      assert.deepEqual($root._list.get(), ['a', { name: 'b' }, 'd'])
      assert.deepEqual(first, ['a'], 'an unchanged slot is not read again')
      assert.equal(length.at(-1), 3)
    })

    it('runs each reader once, after the length is set, however many slots it drops', async () => {
      const $root = createRoot('many')
      const handles = []
      await $root._list.set(Array.from({ length: 50 }, (_, index) => `item${index}`))
      const whole = watch(handles, () => $root._list.get().length + ':' + $root._list.get().join(','))
      const last = watch(handles, () => $root._list[49].get())

      await $root._list.set(['item0'])
      stop(handles)

      assert.deepEqual(whole.slice(1), ['1:item0'], 'one run, which sees the array as set')
      assert.deepEqual(last, ['item49', undefined])
    })

    it('does not subscribe a reaction that sets a shorter array to that array', async () => {
      const $root = createRoot('ownWrite')
      await $root._list.set(['a', 'b', 'c'])
      let scheduled = 0
      let write
      const handle = reaction(() => { write = $root._list.set(['a']) }, { scheduler: () => { scheduled += 1 } })
      await write
      handle.dispose()

      assert.deepEqual($root._list.get(), ['a'])
      assert.equal(scheduled, 0)
    })
  })
})
