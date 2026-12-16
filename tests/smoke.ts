// Smallest end-to-end check of the shipped artifacts: the host half and the
// client half both load, and both name the package that ships them.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const host = await import(join(root, 'dist', 'host', 'index.js'))
const client = readFileSync(join(root, 'dist', 'client', 'client.js'), 'utf8')

let ok = 0
const fail: string[] = []
function A(name: string, cond: boolean) {
	if (cond) ok += 1
	else fail.push(name)
}

A('host half exports the package name', host.name === pkg.name)
A('client half is loaded under the package name', client.includes('load({ id: "' + pkg.name + '"'))
A('client half names the package as its plugin id', client.includes('var PLUGIN_ID = "' + pkg.name + '"'))

console.log('smoke: ' + ok + ' ok, ' + fail.length + ' failed')
if (fail.length) {
	for (const name of fail) console.error('FAIL: ' + name)
	process.exit(1)
}
