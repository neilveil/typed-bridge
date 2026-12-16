/**
 * Tests of the package as an app installs it: `npm pack` is unpacked into a small app under
 * .tmp/, which type-checks against it and imports it. The app sits inside this repo, so the package
 * finds its dependencies without an install.
 *
 * Run: `npm run test:package` (it builds dist/ first)
 */

import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { dirname, join } from 'node:path'

const ROOT = join(__dirname, '..')
const APP = join(ROOT, '.tmp/package-test')
const PACKAGE = join(APP, 'node_modules/typed-bridge')

// The readme's quick start, plus the other values an app tends to export without a type of their own
const BRIDGE_SOURCE = `
import type { CorsOptions } from 'cors'
import { createBridge, defineBridge, defineEntry, getTools, z, type CreateBridgeOptions } from 'typed-bridge'

export const fetch = defineEntry({
    description: 'Fetch a user by ID',
    annotations: { readOnlyHint: true },
    args: z.object({ id: z.number().min(1) }),
    res: z.object({ id: z.number(), name: z.string().nullable() }),
    handler: async (args, context: { userId: string }) => ({ id: args.id, name: context.userId })
})

export const entries = { 'user.fetch': fetch }
export const tools = getTools(entries)
export const start = () => createBridge(defineBridge(entries), 8080, '/bridge', { entries, mcp: true })

// An app that has @types/cors can still pass its own options object
const corsOptions: CorsOptions = { origin: ['https://app.example.com', /\\.example\\.com$/] }
export const options: CreateBridgeOptions = { cors: corsOptions }

export default defineBridge(entries)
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
        await test(`an exported bridge compiles with declaration: true under ${moduleResolution}`, () => {
            writeTsConfig({
                module,
                moduleResolution,
                target: 'es2022',
                strict: true,
                esModuleInterop: true,
                declaration: true,
                outDir: 'out'
            })
            const { status, output } = runNode(require.resolve('typescript/bin/tsc'), '--project', APP)
            assert(status === 0, output)
        })

    // A package without types of its own needs an @types package in the app. Without one, what it
    // types is silently `any`.
    await test("the published types need no @types package except express's", () => {
        const untyped = [...importsOfPublishedTypes()].filter(name => name !== 'express' && !hasOwnTypes(name))
        assert(!untyped.length, `Imports untyped packages: ${untyped.join(', ')}`)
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
}

function writeTsConfig(compilerOptions: Record<string, unknown>) {
    writeFileSync(join(APP, 'tsconfig.json'), JSON.stringify({ compilerOptions, files: ['bridge.ts'] }))
}

function runNode(script: string, ...args: string[]): { status: number | null; output: string } {
    const { status, stdout, stderr } = spawnSync(process.execPath, [script, ...args], { cwd: APP, encoding: 'utf8' })
    return { status, output: stdout + stderr }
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

function hasOwnTypes(name: string): boolean {
    if (name.startsWith('node:') || builtinModules.includes(name)) return true

    const manifest = JSON.parse(readFileSync(join(packageFolder(name), 'package.json'), 'utf8'))
    return Boolean(manifest.types ?? manifest.typings)
}

main()
