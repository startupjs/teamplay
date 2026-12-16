// Edge cases of the observer() wrapper (react/wrapIntoSuspense.js): its
// options, the retries it schedules, a SuspenseGroup's defaults, a wrapper
// whose render React discards, and the order of its store subscriptions.
import '../src/diagnostics/index.ts' // 'teamplay/diagnostics' first, as an app does
import { createElement as el, Suspense, useContext } from 'react'
import { afterEach, beforeAll, describe, expect, it } from '@jest/globals'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { $, diagnostics, observer, SuspenseGroup, useSuspenseGroupScheduleUpdate } from '../src/index.ts'
import { diag } from '../src/diagnostics/hooks.ts'
import { ComponentMetaContext, useScheduleUpdate } from '../src/react/helpers.ts'
import wrapIntoSuspense from '../src/react/wrapIntoSuspense.js'
import { runGc } from '../test/_helpers.js'
import connect from '../src/connect/test.js'

beforeAll(connect)
afterEach(cleanup)
afterEach(() => diagnostics.disable())
afterEach(runGc)

describe('observer() wrapper options', () => {
  it('needs a Component', () => {
    expect(() => wrapIntoSuspense()).toThrow(TypeError)
  })

  it('needs a fallback when suspenseProps are given', () => {
    expect(() => observer(() => null, { suspenseProps: {} })).toThrow(/fallback/)
  })

  it('names its wrapper in diagnostics by displayName, then name, then Anonymous', () => {
    diagnostics.enable({ trace: true })
    diagnostics.clearTrace()

    function Named () { return el('span', {}, 'named') }
    const Displayed = () => el('span', {}, 'displayed')
    Displayed.displayName = 'ShownName'
    const anonymous = [() => el('span', {}, 'anonymous')][0]

    const wrappers = [Named, Displayed, anonymous].map(Component => wrapIntoSuspense({ Component }))
    render(el('div', {}, ...wrappers.map((Wrapper, index) => el(Wrapper, { key: index }))))

    const names = diagnostics.getTrace({ type: 'react.adm.create' }).map(event => event.key)
    expect(names).toEqual(['Named', 'ShownName', 'Anonymous'])
  })
})

describe('observer() wrapper retries', () => {
  it('refuses to schedule a retry for a value that is not a promise', () => {
    let scheduleUpdate
    const Child = observer(() => {
      scheduleUpdate = useScheduleUpdate()
      return null
    })
    render(el(Child))
    expect(() => scheduleUpdate(42)).toThrow('scheduleUpdate() expects a promise')
  })

  it('re-renders once for a promise scheduled twice, and not for one a newer promise replaced', async () => {
    let renders = 0
    let scheduleUpdate
    const Child = observer(() => {
      renders++
      scheduleUpdate = useScheduleUpdate()
      return el('span', {}, 'child')
    })
    render(el(Child))
    expect(renders).toBe(1)

    const first = deferred()
    act(() => {
      scheduleUpdate(first.promise)
      scheduleUpdate(first.promise)
    })
    await act(async () => {
      first.resolve()
      await first.promise
    })
    expect(renders).toBe(2)

    const replaced = deferred()
    const newer = deferred()
    act(() => {
      scheduleUpdate(replaced.promise)
      scheduleUpdate(newer.promise)
    })
    await act(async () => {
      replaced.resolve()
      await replaced.promise
    })
    expect(renders).toBe(2)
    await act(async () => {
      newer.resolve()
      await newer.promise
    })
    expect(renders).toBe(3)
  })
})

describe('SuspenseGroup defaults', () => {
  it('shows nothing while its first content loads when no fallback is given', async () => {
    const wake = deferred()
    let ready = false
    const Child = observer(() => {
      if (!ready) throw wake.promise
      return el('span', { 'data-testid': 'group-content' }, 'Ready')
    })

    const { container } = render(el('div', { 'data-testid': 'host' }, el(SuspenseGroup, null, el(Child))))
    expect(container.querySelector('[data-testid="host"]').textContent).toBe('')

    await act(async () => {
      ready = true
      wake.resolve()
      await wake.promise
    })
    await waitFor(() => {
      expect(container.querySelector('[data-testid="group-content"]')).toBeTruthy()
    })
  })

  it('refuses to schedule a group retry for a value that is not a promise', () => {
    let scheduleGroupUpdate
    const Child = observer(() => {
      scheduleGroupUpdate = useSuspenseGroupScheduleUpdate()
      return null
    })
    render(el(SuspenseGroup, null, el(Child)))
    expect(() => scheduleGroupUpdate(42)).toThrow('scheduleUpdate() expects a promise')
  })
})

describe('observer() wrapper whose render React discards', () => {
  it('runs its destroy callbacks once it is collected, even when one throws', async () => {
    const wake = deferred()
    let registered = 0
    let released = 0
    const Holder = observer(() => {
      const { cache } = useContext(ComponentMetaContext)
      cache.onDestroy(() => { throw Error('cleanup failed') })
      cache.onDestroy(() => { released++ })
      registered++
      return el('span', {}, 'holder')
    })
    function NeverReady () { throw wake.promise }

    const { unmount } = render(
      el(Suspense, { fallback: el('span', {}, 'loading') }, el(Holder), el(NeverReady))
    )
    unmount()
    await act(async () => {
      wake.resolve()
      await wake.promise
    })
    expect(registered).toBeGreaterThan(0)

    // collected after React lets go of the discarded render
    await collectUntil(() => released === registered)
    expect(released).toBe(registered)
  })
})

describe('observer() wrapper cache', () => {
  it('keeps a value across renders of the same wrapper', () => {
    const seen = []
    const $tick = $(0)
    const Child = observer(() => {
      const { cache } = useContext(ComponentMetaContext)
      const tick = $tick.get()
      if (!cache.has('first')) cache.set('first', tick)
      seen.push([cache.has('first'), cache.get('first'), tick])
      return el('span', {}, String(tick))
    })
    render(el(Child))
    act(() => { $tick.set(1) })

    expect(seen.at(0)).toEqual([true, 0, 0])
    expect(seen.at(-1)).toEqual([true, 0, 1])
  })

  it('runs a destroy callback when the wrapper unmounts, unless it was removed before', async () => {
    const ran = []
    const Child = observer(() => {
      const { cache } = useContext(ComponentMetaContext)
      cache.onDestroy(() => { ran.push('kept') })
      const remove = cache.onDestroy(() => { ran.push('removed') })
      remove()
      return el('span', {}, 'child')
    })
    const { unmount } = render(el(Child))
    unmount()

    await waitFor(() => {
      expect(ran).toEqual(['kept'])
    })
  })
})

describe('observer() wrapper subscriptions', () => {
  it('keeps a newer listener when an older subscription ends, and schedules its release once', () => {
    let adm
    diagnostics.enable()
    const noteAdmCreated = diag.noteAdmCreated
    diag.noteAdmCreated = (created, ...args) => {
      adm ??= created
      return noteAdmCreated(created, ...args)
    }
    try {
      const Child = observer(() => el('span', {}, 'child'))
      render(el(Child))
    } finally {
      diag.noteAdmCreated = noteAdmCreated
    }
    cleanup()

    const older = () => {}
    const newer = () => {}
    const endOlder = adm.subscribe(older)
    const endNewer = adm.subscribe(newer)
    endOlder()
    expect(adm.onStoreChange).toBe(newer)
    const releaseTimer = adm.destroyTimer
    expect(releaseTimer).toBeDefined()

    endNewer()
    expect(adm.onStoreChange).toBeUndefined()
    expect(adm.destroyTimer).toBe(releaseTimer)
  })
})

function deferred () {
  let resolveDeferred
  const promise = new Promise(resolve => { resolveDeferred = resolve })
  return { promise, resolve: resolveDeferred }
}

async function collectUntil (done, attempts = 20) {
  for (let attempt = 0; attempt < attempts && !done(); attempt++) await runGc()
}
