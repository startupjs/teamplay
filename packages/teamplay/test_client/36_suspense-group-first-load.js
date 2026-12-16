// Observers rendered in a SuspenseGroup's first load: the group reveals them
// together, and after that they keep their DOM and state when they re-render
// or suspend again (no remount), while a later suspension stays local.
import { createElement as el, lazy, useState } from 'react'
import { afterEach, beforeAll, describe, expect, it } from '@jest/globals'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { $, observer, SuspenseGroup, useSuspenseGroupScheduleUpdate } from '../src/index.ts'
import connect from '../src/connect/test.js'
import { runGc } from '../test/_helpers.js'

beforeAll(connect)
afterEach(cleanup)
afterEach(runGc)

describe('SuspenseGroup first load', () => {
  it('keeps an observer from the first load mounted when it re-renders after the reveal', () => {
    const $label = $('first')
    let mounts = 0

    const FirstLoad = observer(() => {
      const [count, setCount] = useState(() => {
        mounts++
        return 0
      })
      return el('button', {
        'data-testid': 'first-load-observer',
        onClick: () => setCount(count + 1)
      }, `${$label.get()} ${count}`)
    })

    const { container } = render(
      el(SuspenseGroup, {
        fallback: el('div', { 'data-testid': 'group-fallback' }, 'Loading')
      }, el(FirstLoad))
    )

    const node = container.querySelector('[data-testid="first-load-observer"]')
    expect(node.textContent).toBe('first 0')
    act(() => { node.click() })
    expect(node.textContent).toBe('first 1')

    act(() => { $label.set('second') })

    const rendered = container.querySelector('[data-testid="first-load-observer"]')
    expect(rendered).toBe(node)
    expect(rendered.textContent).toBe('second 1')
    expect(mounts).toBe(1)
  })

  it('reveals observers that suspend in the first load together, behind the group fallback', async () => {
    const wake = deferred()
    let ready = false

    const Fast = observer(() => el('div', { 'data-testid': 'fast' }, 'Fast'))
    const Slow = observer(() => {
      if (!ready) throw wake.promise
      return el('div', { 'data-testid': 'slow' }, 'Slow')
    })

    const { container } = render(
      el(SuspenseGroup, {
        fallback: el('div', { 'data-testid': 'group-fallback' }, 'Loading')
      }, el(Fast), el(Slow))
    )

    expect(container.querySelector('[data-testid="group-fallback"]')).toBeTruthy()
    expect(container.querySelector('[data-testid="fast"]')).toBeFalsy()

    await act(async () => {
      ready = true
      wake.resolve()
      await wake.promise
    })

    await waitFor(() => {
      expect(container.querySelector('[data-testid="slow"]')).toBeTruthy()
    })
    expect(container.querySelector('[data-testid="fast"]')).toBeTruthy()
    expect(container.querySelector('[data-testid="group-fallback"]')).toBeFalsy()
  })

  it('keeps the node of a first-load observer that suspends again, and its siblings visible', async () => {
    const wake = deferred()
    const $load = $(false)
    let ready = false
    let mounts = 0

    const Loader = observer(() => {
      useState(() => { mounts++ })
      if ($load.get() && !ready) throw wake.promise
      return el('div', { 'data-testid': 'loader' }, $load.get() ? 'Loaded' : 'Idle')
    })
    const Sibling = observer(() => el('div', { 'data-testid': 'sibling' }, 'Sibling'))

    const { container } = render(
      el(SuspenseGroup, {
        fallback: el('div', { 'data-testid': 'group-fallback' }, 'Loading')
      }, el(Loader), el(Sibling))
    )

    const node = container.querySelector('[data-testid="loader"]')
    expect(node.textContent).toBe('Idle')

    await act(async () => {
      $load.set(true)
      await Promise.resolve()
    })

    expect(container.querySelector('[data-testid="group-fallback"]')).toBeFalsy()
    expect(container.querySelector('[data-testid="sibling"]')).toBeTruthy()

    await act(async () => {
      ready = true
      wake.resolve()
      await wake.promise
    })

    await waitFor(() => {
      expect(container.querySelector('[data-testid="loader"]')?.textContent).toBe('Loaded')
    })
    expect(container.querySelector('[data-testid="loader"]')).toBe(node)
    expect(mounts).toBe(1)
  })

  it('keeps a later suspension local for an observer that gave the group its first-load promise', async () => {
    const first = deferred()
    const again = deferred()
    const $load = $(false)
    let firstReady = false
    let againReady = false
    let mounts = 0

    const Loader = observer(() => {
      const scheduleGroupUpdate = useSuspenseGroupScheduleUpdate()
      useState(() => { mounts++ })
      if (!firstReady) {
        scheduleGroupUpdate(first.promise)
        throw first.promise
      }
      if ($load.get() && !againReady) throw again.promise
      return el('div', { 'data-testid': 'loader' }, $load.get() ? 'Loaded' : 'Idle')
    })
    const Sibling = observer(() => el('div', { 'data-testid': 'sibling' }, 'Sibling'))

    const { container } = render(
      el(SuspenseGroup, {
        fallback: el('div', { 'data-testid': 'group-fallback' }, 'Loading')
      }, el(Loader), el(Sibling))
    )
    expect(container.querySelector('[data-testid="group-fallback"]')).toBeTruthy()

    await act(async () => {
      firstReady = true
      first.resolve()
      await first.promise
    })
    await waitFor(() => {
      expect(container.querySelector('[data-testid="loader"]')?.textContent).toBe('Idle')
    })
    const node = container.querySelector('[data-testid="loader"]')
    const sibling = container.querySelector('[data-testid="sibling"]')
    const firstMounts = mounts

    await act(async () => {
      $load.set(true)
      await Promise.resolve()
    })

    expect(container.querySelector('[data-testid="group-fallback"]')).toBeFalsy()
    expect(sibling.style.display).not.toBe('none')

    await act(async () => {
      againReady = true
      again.resolve()
      await again.promise
    })

    await waitFor(() => {
      expect(container.querySelector('[data-testid="loader"]')?.textContent).toBe('Loaded')
    })
    expect(container.querySelector('[data-testid="loader"]')).toBe(node)
    expect(mounts).toBe(firstMounts)
  })
})

describe('SuspenseGroup first load with a lazy component', () => {
  it('reveals once a lazy component below a first-load observer loads', async () => {
    let resolveLazy
    const Lazy = lazy(() => new Promise(resolve => {
      resolveLazy = () => resolve({ default: () => el('span', { 'data-testid': 'lazy' }, 'Lazy') })
    }))
    const Page = observer(() => el('div', {}, el(Lazy), el('span', { 'data-testid': 'beside' }, 'Beside')))

    const { container } = render(
      el(SuspenseGroup, {
        fallback: el('div', { 'data-testid': 'group-fallback' }, 'Loading')
      }, el(Page))
    )
    expect(container.querySelector('[data-testid="group-fallback"]')).toBeTruthy()

    await act(async () => { resolveLazy() })

    await waitFor(() => {
      expect(container.querySelector('[data-testid="group-fallback"]')).toBeFalsy()
    })
    expect(container.querySelector('[data-testid="lazy"]')).toBeTruthy()
    expect(container.querySelector('[data-testid="beside"]')).toBeTruthy()
  })

  it('reveals once the chunk of a lazy component, a first-load observer\'s only child, resolves', async () => {
    let resolveLazy
    const Lazy = lazy(() => new Promise(resolve => {
      resolveLazy = () => resolve({ default: () => el('span', { 'data-testid': 'lazy' }, 'Lazy') })
    }))
    const Shell = observer(() => el(Lazy))

    const { container } = render(
      el(SuspenseGroup, {
        fallback: el('div', { 'data-testid': 'group-fallback' }, 'Loading')
      }, el(Shell))
    )
    expect(container.querySelector('[data-testid="group-fallback"]')).toBeTruthy()

    await act(async () => { resolveLazy() })
    await untilTurns(() => container.querySelector('[data-testid="lazy"]'))

    expect(container.querySelector('[data-testid="lazy"]')).toBeTruthy()
    expect(container.querySelector('[data-testid="group-fallback"]')).toBeFalsy()
  })

  it('reveals once a load the group was not given settles (a preloadable component)', async () => {
    // a component whose code can load ahead: it throws its own load's promise,
    // which nothing gives to the group, until the code is there
    const load = deferred()
    let loaded
    const preload = () => load.promise.then(module => { loaded = module })
    let pending
    function Preloadable () {
      if (!loaded) throw (pending ??= preload())
      return el(loaded.Panel)
    }
    const Shell = observer(() => el('div', {}, el(Preloadable), el('span', { 'data-testid': 'beside' }, 'Beside')))

    const { container } = render(
      el(SuspenseGroup, {
        fallback: el('div', { 'data-testid': 'group-fallback' }, 'Loading')
      }, el(Shell))
    )
    expect(container.querySelector('[data-testid="group-fallback"]')).toBeTruthy()

    await act(async () => {
      load.resolve({ Panel: () => el('span', { 'data-testid': 'panel' }, 'Panel') })
      await pending
    })
    await untilTurns(() => container.querySelector('[data-testid="panel"]'))

    expect(container.querySelector('[data-testid="panel"]')).toBeTruthy()
    expect(container.querySelector('[data-testid="beside"]')).toBeTruthy()
    expect(container.querySelector('[data-testid="group-fallback"]')).toBeFalsy()
  })

  it('waits for the promises given to the group, then for the lazy component', async () => {
    const given = deferred()
    let givenReady = false
    let resolveLazy
    const Lazy = lazy(() => new Promise(resolve => {
      resolveLazy = () => resolve({ default: () => el('span', { 'data-testid': 'lazy' }, 'Lazy') })
    }))
    const Given = observer(() => {
      const scheduleGroupUpdate = useSuspenseGroupScheduleUpdate()
      if (!givenReady) {
        scheduleGroupUpdate(given.promise)
        throw given.promise
      }
      return el('div', { 'data-testid': 'given' }, 'Given')
    })
    const Page = observer(() => el('div', {}, el(Lazy)))

    const { container } = render(
      el(SuspenseGroup, {
        fallback: el('div', { 'data-testid': 'group-fallback' }, 'Loading')
      }, el(Given), el(Page))
    )

    await act(async () => {
      givenReady = true
      given.resolve()
      await given.promise
    })
    // the lazy component still loads: nothing shows yet
    expect(container.querySelector('[data-testid="group-fallback"]')).toBeTruthy()
    expect(container.querySelector('[data-testid="given"]')).toBeFalsy()

    await act(async () => { resolveLazy() })

    await waitFor(() => {
      expect(container.querySelector('[data-testid="lazy"]')).toBeTruthy()
    })
    expect(container.querySelector('[data-testid="given"]')).toBeTruthy()
    expect(container.querySelector('[data-testid="group-fallback"]')).toBeFalsy()
  })

  it('keeps its first-load observers mounted after the reveal, and gives a later observer its own boundary', async () => {
    let resolveLazy
    const Lazy = lazy(() => new Promise(resolve => {
      resolveLazy = () => resolve({ default: () => el('span', { 'data-testid': 'lazy' }, 'Lazy') })
    }))
    const later = deferred()
    const $label = $('first')
    const $showLater = $(false)
    let laterReady = false
    let mounts = 0

    const Later = observer(() => {
      if (!laterReady) throw later.promise
      return el('span', { 'data-testid': 'later' }, 'Later')
    })
    const Page = observer(() => {
      useState(() => { mounts++ })
      return el('div', {},
        el(Lazy),
        el('span', { 'data-testid': 'label' }, $label.get()),
        $showLater.get() ? el(Later) : null
      )
    })

    const { container } = render(
      el(SuspenseGroup, {
        fallback: el('div', { 'data-testid': 'group-fallback' }, 'Loading')
      }, el(Page))
    )
    await act(async () => { resolveLazy() })
    await waitFor(() => {
      expect(container.querySelector('[data-testid="label"]')).toBeTruthy()
    })
    const node = container.querySelector('[data-testid="label"]')
    const firstMounts = mounts

    act(() => { $label.set('second') })

    expect(container.querySelector('[data-testid="label"]')).toBe(node)
    expect(node.textContent).toBe('second')
    expect(mounts).toBe(firstMounts)

    await act(async () => {
      $showLater.set(true)
      await Promise.resolve()
    })

    expect(container.querySelector('[data-testid="group-fallback"]')).toBeFalsy()
    expect(node.parentElement.style.display).not.toBe('none')

    await act(async () => {
      laterReady = true
      later.resolve()
      await later.promise
    })

    await waitFor(() => {
      expect(container.querySelector('[data-testid="later"]')).toBeTruthy()
    })
    expect(container.querySelector('[data-testid="label"]')).toBe(node)
    expect(mounts).toBe(firstMounts)
  })
})

describe('SuspenseGroup first load with a lazy component, later', () => {
  // the price of no remount: a first load with a lazy component renders its
  // observers bare, so a later suspension in one of them shows the group's
  // fallback (its nodes and state kept) until it settles
  it('keeps the node of a first-load observer that suspends later, behind the group fallback', async () => {
    let resolveLazy
    const Lazy = lazy(() => new Promise(resolve => {
      resolveLazy = () => resolve({ default: () => el('span', { 'data-testid': 'lazy' }, 'Lazy') })
    }))
    const wake = deferred()
    const $load = $(false)
    let ready = false
    let mounts = 0

    const Page = observer(() => {
      useState(() => { mounts++ })
      if ($load.get() && !ready) throw wake.promise
      return el('div', {},
        el(Lazy),
        el('span', { 'data-testid': 'label' }, $load.get() ? 'Loaded' : 'Idle')
      )
    })

    const { container } = render(
      el(SuspenseGroup, {
        fallback: el('div', { 'data-testid': 'group-fallback' }, 'Loading')
      }, el(Page))
    )
    await act(async () => { resolveLazy() })
    await waitFor(() => {
      expect(container.querySelector('[data-testid="label"]')).toBeTruthy()
    })
    const node = container.querySelector('[data-testid="label"]')
    const firstMounts = mounts

    await act(async () => {
      $load.set(true)
      await Promise.resolve()
    })

    expect(container.querySelector('[data-testid="group-fallback"]')).toBeTruthy()
    expect(container.querySelector('[data-testid="label"]')).toBe(node)
    expect(node.parentElement.style.display).toBe('none')

    await act(async () => {
      ready = true
      wake.resolve()
      await wake.promise
    })

    await waitFor(() => {
      expect(container.querySelector('[data-testid="label"]')?.textContent).toBe('Loaded')
    })
    expect(container.querySelector('[data-testid="label"]')).toBe(node)
    expect(container.querySelector('[data-testid="group-fallback"]')).toBeFalsy()
    expect(mounts).toBe(firstMounts)
  })
})

// lets React retry for up to `turns` event-loop turns, until `check` passes:
// a fallback still up after them stays up (counted turns, not a timeout)
async function untilTurns (check, turns = 20) {
  for (let turn = 0; turn < turns && !check(); turn++) {
    await act(() => new Promise(resolve => setImmediate(resolve)))
  }
}

function deferred () {
  let resolveDeferred
  const promise = new Promise(resolve => { resolveDeferred = resolve })
  return { promise, resolve: resolveDeferred }
}
