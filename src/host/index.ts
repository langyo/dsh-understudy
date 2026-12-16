/**
 * dsh-understudy — host half.
 *
 * Placeholder until the engine port lands: it only names the plugin so the
 * manifest checks and the build pipeline have both halves to verify.
 */

export const name = 'dsh-understudy'

/** HTTP prefix every route of this plugin is served under. */
const ROUTE_PREFIX = `/plugins/${name}`

export { ROUTE_PREFIX }
