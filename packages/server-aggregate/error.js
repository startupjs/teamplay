import { ACCESS_ERROR_CODES } from './constants.js'

export default class ShareDBAccessError extends Error {
  constructor (code, message) {
    super(message)

    this.CODES = ACCESS_ERROR_CODES
    this.code = code
    this.name = 'ShareDBAccessError'
  }
}

// A query factory throws this for a failure its client may read: its message
// reaches the client. Any other error a factory throws (a database driver's,
// a bug's) may carry query values or internals, so the client gets a generic
// message and the server logs only its category and a fingerprint.
export class PublicAggregationError extends Error {
  constructor (message) {
    super(message)
    this.name = 'PublicAggregationError'
  }
}
