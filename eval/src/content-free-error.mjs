// SPDX-License-Identifier: Apache-2.0
// An error whose message the code wrote itself and that holds no dataset
// text, prompt or model answer (hard rule 6). The QA CLI prints only these;
// any other error's message may quote content (JSON.parse does) and is withheld.
export class ContentFreeError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ContentFreeError'
  }
}

const DEFAULT_GATEWAY_URL = 'https://api.openai.com/v1'
const SAFE_ERROR_TOKEN = /^[A-Za-z0-9_.:-]{1,64}$/

/** Normalize an OpenAI-compatible gateway base URL, treating empty strings as unset. */
export function normalizeGatewayBaseUrl(raw, fallback = DEFAULT_GATEWAY_URL) {
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  return (trimmed || fallback).replace(/\/+$/, '')
}

/** A safe, content-free error field value: short identifier or bounded integer. */
export function safeErrorField(value) {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 999999) {
    return String(value)
  }
  if (typeof value === 'string' && SAFE_ERROR_TOKEN.test(value)) {
    return value
  }
  return null
}

/**
 * Extract only content-free metadata fields (status, code, type, param) from an
 * upstream error JSON body — never `error.message` or raw body text (hard rule 6).
 * Handles OpenAI `{ error: { code, type, param } }` and Google/Gemini
 * `{ error: { code, status, message } }` or `[{ error: { code, status, message } }]`.
 */
export function extractGatewayErrorDetail(text) {
  if (typeof text !== 'string' || text.length === 0) return ''
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return ''
  }
  const envelope = Array.isArray(parsed) ? parsed[0] : parsed
  const err = envelope && typeof envelope === 'object' ? envelope.error : null
  if (!err || typeof err !== 'object') return ''
  const fields = [
    ['status', safeErrorField(err.status)],
    ['code', safeErrorField(err.code)],
    ['type', safeErrorField(err.type)],
    ['param', safeErrorField(err.param)],
  ].filter(([, value]) => value !== null)
  return fields.length > 0 ? ` (${fields.map(([k, v]) => `${k}=${v}`).join('; ')})` : ''
}

/** Build a ContentFreeError from a non-OK gateway response without quoting message/body text. */
export async function gatewayErrorFromResponse(res) {
  const text = await res.text().catch(() => '')
  const detail = extractGatewayErrorDetail(text)
  return new ContentFreeError(`gateway error: HTTP ${res.status}${detail}`)
}

/** Parse a gateway JSON response or throw a ContentFreeError on non-OK / non-JSON responses. */
export async function parseGatewayJson(res) {
  if (!res.ok) throw await gatewayErrorFromResponse(res)
  try {
    return await res.json()
  } catch {
    throw new ContentFreeError('gateway error: response is not JSON')
  }
}
