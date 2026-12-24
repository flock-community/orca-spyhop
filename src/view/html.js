// @ts-check
// HTML text helpers shared by the panel's view modules (a leaf module: imports nothing).

/** Escapes text for HTML element content and attribute values. @param {unknown} text */
export const escapeHtml = (text) =>
  String(text ?? '').replace(
    /[&<>"']/g,
    (char) => /** @type {Record<string,string>} */ ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]
  )
