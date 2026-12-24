// @ts-check
// DOM helpers of the panel: query an element, create an SVG element.

/** The first element matching a selector (the panel's own ids always exist). */
export const getElement = (/** @type {string} */ selector) => /** @type {HTMLElement} */ (document.querySelector(selector))
const SVGNS = 'http://www.w3.org/2000/svg'
/** @param {string} tag @param {Record<string, any>} attrs @param {Element} [parent] */
export const svgElement = (tag, attrs = {}, parent) => {
  const element = document.createElementNS(SVGNS, tag)
  for (const name in attrs) element.setAttribute(name, String(attrs[name]))
  if (parent) parent.appendChild(element)
  return element
}
