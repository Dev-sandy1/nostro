/**
 * Errors as RFC 9457 problem details (`application/problem+json`), each with
 * a stable `code` a client can branch on.
 */

export type ProblemCode =
  | 'unauthorized'
  | 'forbidden'
  | 'invalid_request'
  | 'body_too_large'
  | 'unsupported_media_type'
  | 'invalid_expectation'
  | 'invalid_resolution'
  | 'invalid_account'
  | 'resolution_refused'
  | 'not_found'
  | 'reference_taken'
  | 'muxed_id_taken'
  | 'fingerprint_taken'
  | 'expectation_conflict'
  | 'event_history_pruned'
  | 'consumer_position_conflict'
  | 'invalid_replay'
  | 'config_managed'
  | 'has_open_expectations'
  | 'journal_period_has_blockers'
  | 'journal_period_backwards'
  | 'journal_period_not_closed'
  | 'aging_history_pruned'
  | 'entity_exists'
  | 'account_assigned'
  | 'invalid_key'
  | 'invalid_export'
  | 'internal'
  | 'not_supported'
  | 'not_payable'
  | 'expectation_closed'
  | 'journal_already_reversed'
  | 'too_many_requests'
  | 'chart_conflict'
  | 'unclassified_account'

export interface Problem {
  readonly type: 'about:blank'
  readonly title: string
  readonly status: number
  readonly code: ProblemCode
  readonly detail: string
}

const TITLES: Readonly<Record<number, string>> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  409: 'Conflict',
  410: 'Gone',
  413: 'Content Too Large',
  415: 'Unsupported Media Type',
  422: 'Unprocessable Content',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  501: 'Not Implemented',
}

export class HttpProblem extends Error {
  constructor(
    public readonly status: number,
    public readonly code: ProblemCode,
    detail: string,
    /** Response headers to send with the problem, e.g. `retry-after` on a 429. */
    public readonly headers: Readonly<Record<string, string>> = {},
  ) {
    super(detail)
    this.name = 'HttpProblem'
  }

  toJSON(): Problem {
    return { type: 'about:blank', title: TITLES[this.status] ?? 'Error', status: this.status, code: this.code, detail: this.message }
  }
}
