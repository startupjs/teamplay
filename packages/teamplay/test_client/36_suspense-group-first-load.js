// Observers rendered in a SuspenseGroup's first load: the group reveals them
// together, and after that they keep their DOM and state when they re-render
// or suspend again (no remount), while a later suspension stays local.
import { createElement as el, useState } from 'react'
import { afterEach, beforeAll, describe, expect, it } from '@jest/globals'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { $, observer, SuspenseGroup } from '../src/index.ts'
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
})

function deferred () {
  let resolveDeferred
  const promise = new Promise(resolve => { resolveDeferred = resolve })
  return { promise, resolve: resolveDeferred }
}
