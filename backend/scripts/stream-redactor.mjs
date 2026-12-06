import { Buffer } from 'node:buffer'
import { StringDecoder } from 'node:string_decoder'

/**
 * Streaming secret redactor that redacts BEFORE slicing the trailing overlap
 * window, preventing credentials split across arbitrary chunk boundaries from
 * leaking.
 *
 * @param {Array<[string, string]>} replacements - [secret, mask] pairs
 * @param {(text: string) => void} write - output sink
 */
export function createStreamRedactor(replacements, write) {
  const active = replacements
    .filter(([secret]) => typeof secret === 'string' && secret.length > 0)
    .sort((a, b) => b[0].length - a[0].length)
  const overlap = active.reduce((max, [secret]) => Math.max(max, secret.length - 1), 0)
  const decoder = new StringDecoder('utf8')
  let pending = ''

  const redact = (text) => {
    let out = text
    for (const [secret, mask] of active) out = out.replaceAll(secret, mask)
    return out
  }

  return {
    push(chunk) {
      const piece = Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk)
      const redacted = redact(pending + piece)
      if (overlap > 0 && redacted.length > overlap) {
        const safeLength = redacted.length - overlap
        write(redacted.slice(0, safeLength))
        pending = redacted.slice(safeLength)
      } else {
        pending = redacted
      }
    },
    end() {
      const tail = decoder.end()
      const final = redact(pending + tail)
      pending = ''
      if (final) write(final)
    }
  }
}
