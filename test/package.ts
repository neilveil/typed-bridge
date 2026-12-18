/**
 * Tests of the package as an app installs it: `npm pack` is unpacked into a small app under
 * .tmp/, which type-checks against it, imports it and generates a client with it. The app sits
 * inside this repo, so the package finds its dependencies without an install.
 *
 * Run: `npm run test:package` (it builds dist/ first)
 */

import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { dirname, join } from 'node:path'
import { buildSync } from 'esbuild'

const ROOT = join(__dirname, '..')
const APP = join(ROOT, '.tmp/package-test')
const PACKAGE = join(APP, 'node_modules/typed-bridge')

// The readme's quick start, plus the other values an app tends to export without a type of their own
const BRIDGE_SOURCE = `
import type { CorsOptions } from 'cors'
import { createBridge, defineBridge, defineEntry, getTools, tbConfig, z, type CreateBridgeOptions } from 'typed-bridge'

export const fetch = defineEntry({
    description: 'Fetch a user by ID',
    annotations: { readOnlyHint: true },
    args: z.object({ id: z.number().min(1) }),
    res: z.object({ id: z.number(), name: z.string().nullable() }),
    handler: async (args, context: { userId: string }) => ({ id: args.id, name: context.userId })
})

export const entries = { 'user.fetch': fetch }
export const tools = getTools(entries)
export const settings = { bridge: tbConfig }
export const start = () => createBridge(defineBridge(entries), 8080, '/bridge', { entries, mcp: true })

// An app that has @types/cors can still pass its own options object
const corsOptions: CorsOptions = { origin: ['https://app.example.com', /\\.example\\.com$/] }
export const options: CreateBridgeOptions = { cors: corsOptions }

export default defineBridge(entries)
`

// A package of a monorepo that holds only the sign-in, so nothing in it imports 'typed-bridge' itself
const SIGN_IN_SOURCE = `
import { mcpOAuth, memoryStore } from 'typed-bridge/oauth'

export const oauth = mcpOAuth({
    publicUrl: 'https://api.example.com',
    secret: 'at-least-32-characters-of-a-secret',
    loginUrl: 'https://app.example.com/connect',
    subject: context => context.userId,
    store: memoryStore()
})
export const oauthEntries = oauth.entries
`

let passed = 0
let failed = 0

const test = async (name: string, fn: () => Promise<void> | void) => {
    try {
        await fn()
        passed++
        console.log(`  ✅ ${name}`)
    } catch (error: unknown) {
        failed++
        console.error(`  ❌ ${name}: ${error instanceof Error ? error.message : String(error)}`)
    }
}

const assert = (condition: boolean, message: string) => {
    // A failed compile can print hundreds of lines; the first few name the problem
    if (!condition) throw new Error(message.slice(0, 600))
}

async function main() {
    installPackage()

    console.log('\n--- Types ---\n')

    for (const [module, moduleResolution] of [
        ['nodenext', 'nodenext'],
        ['esnext', 'bundler'],
        ['commonjs', 'node10']
    ])
        for (const [what, file] of [
            ['bridge', 'bridge.ts'],
            ['sign-in', 'sign-in.ts']
        ])
            await test(`an exported ${what} compiles with declaration: true under ${moduleResolution}`, () => {
                writeTsConfig(
                    {
                        module,
                        moduleResolution,
                        target: 'es2022',
                        strict: true,
                        esModuleInterop: true,
                        declaration: true,
                        outDir: 'out'
                    },
                    file
                )
                const { status, output } = runNode(require.resolve('typescript/bin/tsc'), '--project', APP)
                assert(status === 0, output)
            })

    // A package without types of its own needs an @types package in the app. Without one, what it
    // types is silently `any`.
    await test("the published types need no @types package except express's", () => {
        const untyped = [...importsOfPublishedTypes()].filter(name => name !== 'express' && !hasOwnTypes(name))
        assert(!untyped.length, `Imports untyped packages: ${untyped.join(', ')}`)
    })

    // Each one downloads with every install of the package. quickjs-emscripten, 8.4 MB, stayed on after the
    // code that loaded it was gone.
    await test('every dependency is loaded by the published code', () => {
        const manifest = JSON.parse(readFileSync(join(PACKAGE, 'package.json'), 'utf8'))
        const loaded = packagesLoadedBy(join(PACKAGE, 'dist'))
        const unused = Object.keys(manifest.dependencies ?? {}).filter(name => !loaded.has(name))
        assert(!unused.length, `Nothing loads ${unused.join(', ')}`)
    })

    console.log('\n--- Imports ---\n')

    await test('an ES module can import express and the rest by name', () => {
        writeFileSync(
            join(APP, 'app.mjs'),
            `import { createBridge, express, Router, z } from 'typed-bridge'
             console.log([createBridge, express, express.json, Router, z.object].map(value => typeof value).join())`
        )
        const { output } = runNode(join(APP, 'app.mjs'))
        assert(output.trim() === 'function,function,function,function,function', output)
    })

    // oidc-provider stores each token under the name of its class. With those names shortened, the server
    // used to start, register clients and show the sign-in page, and then refuse every code.
    await test('a minified bundle refuses to start the sign-in, unless it keeps class names', () => {
        const minified = runBundle('sign-in.ts', { minify: true })
        assert(minified.status === 1, `Started: ${minified.output}`)
        assert(minified.output.includes("mcpOAuth: the bundler renamed oidc-provider's classes"), minified.output)

        const kept = runBundle('sign-in.ts', { minify: true, keepNames: true })
        assert(kept.status === 0, kept.output)
    })

    console.log('\n--- The client generator ---\n')

    for (const compilerOptions of [
        {},
        { target: 'es2022' },
        { module: 'esnext' },
        { module: 'commonjs' },
        { module: 'nodenext' },
        { module: 'esnext', moduleResolution: 'bundler' },
        // TypeScript refuses the whole config over one option it doesn't know, such as one from a
        // newer version than typed-bridge's
        { module: 'nodenext', strict: true, optionFromTheFuture: true }
    ])
        await test(`the client has the real types with ${JSON.stringify(compilerOptions)}`, () => {
            writeTsConfig(compilerOptions)
            assertClientTypes(generateClient())
        })

    await test('an explicit strict: false is left alone', () => {
        writeTsConfig({ module: 'commonjs', strict: false })
        const client = generateClient()
        assert(client.includes('Promise<{ id: number; name?: string; }>'), client)
    })

    // What an alias it can't follow brings in is `any` in the client, without an error
    await test("the app's own path aliases are followed", () => {
        writeFileSync(
            join(APP, 'aliased.ts'),
            `import { defineBridge } from 'typed-bridge'
             import { fetch } from '@/bridge'
             export default defineBridge({ 'user.fetch': fetch })`
        )
        writeTsConfig({ module: 'esnext', paths: { '@/*': ['./*'] } })
        assertClientTypes(generateClient('./aliased.ts'))
    })

    // npm puts the app's TypeScript next to rollup-plugin-dts, and version 7 exports nothing but
    // its version number
    await test("it works next to the app's own TypeScript 7", () => {
        mkdirSync(join(APP, 'node_modules/typescript'))
        writeFileSync(
            join(APP, 'node_modules/typescript/package.json'),
            '{ "name": "typescript", "version": "7.0.2", "main": "./version.cjs" }'
        )
        writeFileSync(join(APP, 'node_modules/typescript/version.cjs'), "exports.version = '7.0.2'")
        cpSync(packageFolder('rollup-plugin-dts'), join(APP, 'node_modules/rollup-plugin-dts'), { recursive: true })
        mkdirSync(join(PACKAGE, 'node_modules'))
        symlinkSync(packageFolder('typescript'), join(PACKAGE, 'node_modules/typescript'), 'junction')

        writeTsConfig({ module: 'nodenext', strict: true })
        assertClientTypes(generateClient())
    })

    rmSync(APP, { recursive: true })

    console.log(`\n--- Results: ${passed} passed, ${failed} failed ---\n`)
    process.exit(failed > 0 ? 1 : 0)
}

// --- Helpers ---

const packageFolder = (name: string): string => join(ROOT, 'node_modules', name)

function installPackage() {
    rmSync(APP, { recursive: true, force: true })
    mkdirSync(PACKAGE, { recursive: true })

    const packed = execFileSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', APP], {
        cwd: ROOT,
        encoding: 'utf8'
    })
    const [{ filename }] = JSON.parse(packed) as { filename: string }[]
    execFileSync('tar', ['-xzf', join(APP, filename), '-C', PACKAGE, '--strip-components', '1'])

    writeFileSync(join(APP, 'package.json'), '{ "name": "app", "private": true }')
    writeFileSync(join(APP, 'bridge.ts'), BRIDGE_SOURCE)
    writeFileSync(join(APP, 'sign-in.ts'), SIGN_IN_SOURCE)
}

function writeTsConfig(compilerOptions: Record<string, unknown>, file = 'bridge.ts') {
    writeFileSync(join(APP, 'tsconfig.json'), JSON.stringify({ compilerOptions, files: [file] }))
}

function runNode(script: string, ...args: string[]): { status: number | null; output: string } {
    const { status, stdout, stderr } = spawnSync(process.execPath, [script, ...args], { cwd: APP, encoding: 'utf8' })
    return { status, output: stdout + stderr }
}

// Runs a file of the app as one bundle with every dependency in it. esbuild comes with tsx.
function runBundle(file: string, options: { minify?: boolean; keepNames?: boolean }) {
    const bundle = join(APP, 'bundle.mjs')
    buildSync({
        ...options,
        entryPoints: [join(APP, file)],
        outfile: bundle,
        bundle: true,
        platform: 'node',
        format: 'esm',
        // The CommonJS packages in the bundle load Node's own modules with it
        banner: {
            js: `import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);`
        }
    })
    return runNode(bundle)
}

// The generated client's source on one line, so a test reads its types without the formatting
function generateClient(source = './bridge.ts'): string {
    const destination = join(APP, 'client.ts')
    rmSync(destination, { force: true })

    const cli = join(PACKAGE, 'dist/scripts/cli.js')
    const { status, output } = runNode(cli, 'gen-typed-bridge-client', '--src', source, '--dest', './client.ts')
    assert(status === 0, output)

    const client = readFileSync(destination, 'utf8')
    return client.slice(client.indexOf('type TypedBridge =')).split('type TypedBridgeConfig')[0].replace(/\s+/g, ' ')
}

function assertClientTypes(client: string) {
    const expected = "'user.fetch': (args: { id: number; }) => Promise<{ id: number; name: string | null; }>"
    assert(client.includes(expected), `Got ${client}`)
}

// Every package named by the type declarations an app can reach from the package's entry points
function importsOfPublishedTypes(): Set<string> {
    const packages = new Set<string>()
    const seen = new Set<string>()
    const queue = ['dist/index.d.ts', 'dist/oauth/index.d.ts'].map(file => join(PACKAGE, file))

    for (const file of queue) {
        if (seen.has(file)) continue
        seen.add(file)

        for (const [, specifier] of readFileSync(file, 'utf8').matchAll(/(?:from |import\()['"]([^'"]+)['"][;)]/g)) {
            if (!specifier.startsWith('.')) {
                packages.add(specifier)
                continue
            }

            const target = join(dirname(file), specifier)
            queue.push([`${target}.d.ts`, join(target, 'index.d.ts')].find(existsSync) ?? `${target}.d.ts`)
        }
    }

    return packages
}

// Every package the JavaScript in a folder loads, by `require`, `require.resolve` or `import()`
function packagesLoadedBy(folder: string): Set<string> {
    const packages = new Set<string>()

    for (const file of readdirSync(folder, { recursive: true, encoding: 'utf8' })) {
        if (!file.endsWith('.js')) continue

        const source = readFileSync(join(folder, file), 'utf8')
        for (const [, specifier] of source.matchAll(/\b(?:require(?:\.resolve)?|import)\(\s*['"]([^'"]+)['"]\s*\)/g)) {
            if (specifier.startsWith('.')) continue

            // '@scope/name/sub' and 'name/sub' are installed as '@scope/name' and 'name'
            const parts = specifier.split('/')
            packages.add(parts.slice(0, specifier.startsWith('@') ? 2 : 1).join('/'))
        }
    }

    return packages
}

function hasOwnTypes(name: string): boolean {
    if (name.startsWith('node:') || builtinModules.includes(name)) return true

    const manifest = JSON.parse(readFileSync(join(packageFolder(name), 'package.json'), 'utf8'))
    return Boolean(manifest.types ?? manifest.typings)
}

// Until the last line of main(): a test that never settles would end the process early, with a 0
process.exitCode = 1
main()
