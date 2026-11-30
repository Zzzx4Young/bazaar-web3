import { DomainError } from './domain-error.js'
import { paginationPolicy } from './pagination-policy.js'

export function objectInput(
  value: unknown,
  keys: string[],
  required: string[] = keys
): Record<string, unknown> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !keys.includes(key)) ||
    required.some((key) => !(key in value))
  )
    throw new DomainError('INVALID_INPUT')
  return value as Record<string, unknown>
}

export function textInput(value: unknown, max: number) {
  if (typeof value !== 'string' || !value.trim() || [...value].length > max)
    throw new DomainError('INVALID_INPUT')
  return value.trim()
}

export function idInput(value: unknown) {
  if (
    typeof value !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
  )
    throw new DomainError('INVALID_INPUT')
  return value
}

export function positiveInteger(value: unknown, max = 2147483647) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max)
    throw new DomainError('INVALID_INPUT')
  return value
}

export function queryPositiveInteger(value: unknown, fallback: number, max: number) {
  if (value === undefined) return fallback
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,4}$/.test(value))
    throw new DomainError('INVALID_INPUT')
  return positiveInteger(Number(value), max)
}

export function paginationInput(input: Record<string, unknown>) {
  return {
    page: queryPositiveInteger(input.page, paginationPolicy.firstPage, paginationPolicy.maxPage),
    limit: queryPositiveInteger(input.limit, paginationPolicy.defaultLimit, paginationPolicy.maxLimit)
  }
}
