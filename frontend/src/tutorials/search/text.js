// Text handling for the tutorial search: tokens, a light stemmer, typo tolerance.

const STOP = new Set(
  `a about above after again all also am an and any are aren't as at be because been before being below between both but by
can cannot could did do does doing don't down during each few for from further had has have having he her here hers him his how
i if in into is isn't it its itself just me more most my myself no nor not of off on once only or other our ours out over own same
she should so some such than that the their theirs them then there these they this those through to too under until up very was we
were what when where which while who whom why will with would you your yours yourself ive im id its dont doesnt cant wont isnt
please want need like get gets got make makes made way ways thing things something anything everything use used using tell show
help tutorial tutorials app tab page button`.split(/\s+/),
)

/**
 * Splits text into words, which are lowercase alphanumeric runs. "fine-mesh" gives fine and mesh, and "Lj/Cj" gives
 * lj and cj. Apostrophes are dropped.
 *
 * @param {*} text The text. A null or undefined value counts as empty.
 * @returns {string[]} The words in order.
 */
export function words(text) {
  return (
    String(text ?? '')
      .toLowerCase()
      .replace(/[’']/g, '')
      .match(/[a-z0-9]+/g) || []
  )
}

/**
 * Strips common suffixes from a word, enough to equate "meshes", "meshing" and "meshed", or "ports" and "porting".
 * It is not a linguistically correct stemmer. Short words and numbers are left alone.
 *
 * @param {string} word A lowercase word.
 * @returns {string} The stem.
 */
export function stem(word) {
  if (word.length <= 3 || /^\d/.test(word)) return word
  let stripped = word
  if (stripped.endsWith('ies') && stripped.length > 4) stripped = stripped.slice(0, -3) + 'y'
  else if (stripped.endsWith('sses')) stripped = stripped.slice(0, -2)
  else if (stripped.endsWith('xes') || stripped.endsWith('ches') || stripped.endsWith('shes') || stripped.endsWith('zes')) stripped = stripped.slice(0, -2)
  else if (stripped.endsWith('s') && !stripped.endsWith('ss') && !stripped.endsWith('us') && !stripped.endsWith('is')) stripped = stripped.slice(0, -1)
  for (const suffix of ['ingly', 'edly', 'ing', 'ed', 'ly']) {
    if (stripped.endsWith(suffix) && stripped.length - suffix.length >= 3) {
      stripped = stripped.slice(0, -suffix.length)
      if (/(.)\1$/.test(stripped) && !/(ll|ss|zz)$/.test(stripped)) stripped = stripped.slice(0, -1) // stopped -> stop
      else if (suffix !== 'ly' && /[^aeiou][aeiou][^aeiouwxy]$/.test(stripped) && stripped.length <= 4) stripped += 'e' // sized -> size
      break
    }
  }
  if (stripped.endsWith('e') && stripped.length > 4) stripped = stripped.slice(0, -1) // simulate and simulated both give simulat
  return stripped
}

/**
 * The stemmed content words of a text, in order, with stop words dropped.
 *
 * @param {*} text The text.
 * @returns {string[]} The terms.
 */
export function terms(text) {
  return words(text)
    .filter((word) => !STOP.has(word))
    .map(stem)
}

/**
 * The Damerau-Levenshtein distance between two words, which allows swapping two neighboring letters. It gives up
 * early, for typo tolerance on unknown query words.
 *
 * @param {string} a The first word.
 * @param {string} b The second word.
 * @param {number} [max=2] The largest distance of interest.
 * @returns {number} The distance, or max + 1 when it is larger than max.
 */
export function editDistance(a, b, max = 2) {
  if (Math.abs(a.length - b.length) > max) return max + 1
  const previousButOne = []
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const current = [i]
    let rowBest = i
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      let distance = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost)
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        distance = Math.min(distance, previousButOne[j - 2] + 1)
      }
      current[j] = distance
      rowBest = Math.min(rowBest, distance)
    }
    if (rowBest > max) return max + 1
    previousButOne.length = 0
    previousButOne.push(...previous)
    previous = current
  }
  return previous[b.length]
}

/**
 * The closest known term to an unknown one. Words shorter than four letters get no typo tolerance.
 *
 * @param {string} term The unknown term.
 * @param {Iterable<string>} known The known terms.
 * @returns {?string} The nearest known term within one edit (two for words of eight letters or more), or null.
 *   Among equally near terms the shorter one wins.
 */
export function nearestTerm(term, known) {
  if (term.length < 4) return null
  const max = term.length >= 8 ? 2 : 1
  let best = null
  let bestDistance = max + 1
  for (const candidate of known) {
    const distance = editDistance(term, candidate, max)
    if (distance < bestDistance || (distance === bestDistance && best && candidate.length < best.length)) {
      best = candidate
      bestDistance = distance
    }
  }
  return bestDistance <= max ? best : null
}

// Function words that carry no meaning for concept and phrase matching. Unlike STOP this keeps negations ("not",
// "cannot", "doesn't"), because "doesn't work" is exactly what a user in trouble types.
const FUNC = new Set(
  `a an the of in on at to for from by with into onto over under up down out off as is are was were be been am it its this that these those
i me my mine we our you your he she they them their there here and or but so if then than too very just also some any all each
do does did has have had will would should could can may might what which who how when where why`.split(/\s+/),
)

/**
 * The stemmed words of a text with every word kept, function words included, for matching phrases such as "log in"
 * and "log out", which differ only in a function word.
 *
 * @param {*} text The text.
 * @returns {string[]} The stems in order.
 */
export function allStems(text) {
  return words(text).map(stem)
}

/**
 * The stemmed words of a text with function words dropped but negations kept, for concept matching.
 *
 * @param {*} text The text.
 * @returns {string[]} The words in order.
 */
export function core(text) {
  return words(text)
    .filter((word) => !FUNC.has(word))
    .map(stem)
}
