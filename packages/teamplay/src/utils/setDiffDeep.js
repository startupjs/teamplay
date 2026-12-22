import isPlainObject from 'lodash/isPlainObject.js'
import { raw } from '@nx-js/observer-util'
import { runInBatch } from '../orm/batchScheduler.js'

function isReactLike (value) {
  return !!(value && typeof value === 'object' && typeof value.$$typeof === 'symbol')
}

// react-like values never reach it: setDiffDeep() returns them first
function canDeepMutateObject (existing, updated) {
  return isPlainObject(existing) && isPlainObject(updated)
}

// A shorter array's dropped slots are deleted one by one, from the end, before
// the length is set, as splice() does: setting only `length` notifies the
// readers of `length`, and a reader of a dropped slot would never run again.
// In one batch, so each reader runs once, after the length is set (each delete
// notifies the readers of `length` too). The old length is read off the raw
// array: read through the proxy, it would subscribe a reaction that sets the
// array to the array's length.
function setArrayLength (array, length) {
  const from = raw(array).length
  if (from <= length) return Reflect.set(array, 'length', length)
  return runInBatch(() => {
    for (let i = from - 1; i >= length; i--) {
      if (!Reflect.deleteProperty(array, i)) return false
    }
    return Reflect.set(array, 'length', length)
  })
}

export default function setDiffDeep (existing, updated) {
  // Handle primitive types, null, and type mismatches
  if (existing === null || updated === null ||
      typeof existing !== 'object' || typeof updated !== 'object' ||
      Array.isArray(existing) !== Array.isArray(updated)) {
    return updated
  }

  // If the referenced value is the same it means that nothing has changed
  // so we just return the original reference
  if (existing === updated) return existing

  if (isReactLike(existing) || isReactLike(updated)) return updated

  // Handle arrays
  if (Array.isArray(updated)) {
    try {
      if (!setArrayLength(existing, updated.length)) return updated
      for (let i = 0; i < updated.length; i++) {
        const nextValue = setDiffDeep(existing[i], updated[i])
        if (!Reflect.set(existing, i, nextValue)) return updated
      }
      return existing
    } catch {
      return updated
    }
  }

  // Handle non-plain objects - just return them as-is to fully overwrite
  // and don't try to update an old object in-place
  if (!canDeepMutateObject(existing, updated)) return updated

  // Handle objects
  try {
    for (const key of Object.keys(existing)) {
      if (!(key in updated) && !Reflect.deleteProperty(existing, key)) return updated
    }
    for (const key of Object.keys(updated)) {
      const nextValue = setDiffDeep(existing[key], updated[key])
      if (!Reflect.set(existing, key, nextValue)) return updated
    }
    return existing
  } catch {
    return updated
  }
}
