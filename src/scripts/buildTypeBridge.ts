import { createRequire } from 'module'
import path from 'path'
import { rollup } from 'rollup'
import ts from 'typescript'

/**
 * Consumers import `z` from `typed-bridge`, which re-exports typed-bridge's own
 * nested zod (`typed-bridge/node_modules/zod`). When the consumer's bridge has no
 * type annotation, declaration emit must name that nested zod and fails with
 * TS2742 ("cannot be named without a reference to ... This is likely not portable").
 *
 * Aliasing a bare `zod` specifier to typed-bridge's zod makes the inferred types
 * portably nameable, so emit succeeds. The cleaner strips every zod reference
 * afterwards, so this only needs to satisfy the compiler, not the final output.
 */
function resolveCompilerOptions(src: string): ts.CompilerOptions {
    // Preserve the consumer's own path aliases (e.g. `@/*`) so handler files resolve
    const configPath = ts.findConfigFile(path.dirname(path.resolve(src)), ts.sys.fileExists, 'tsconfig.json')

    let options: ts.CompilerOptions = {}
    let baseUrl = process.cwd()
    let paths: Record<string, string[]> = {}

    if (configPath) {
        const read = ts.readConfigFile(configPath, ts.sys.readFile)
        const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, path.dirname(configPath))
        options = parsed.options
        baseUrl = options.baseUrl || path.dirname(configPath)
        paths = { ...(options.paths || {}) }
    }

    try {
        const zodDir = path.dirname(require.resolve('zod/package.json'))
        paths = { ...paths, zod: [zodDir], 'zod/*': [path.join(zodDir, '*')] }
    } catch {
        // zod not resolvable — fall back to default behaviour
    }

    return { baseUrl, paths, ...resolveTypeDefaults(options) }
}

/**
 * The options that decide whether the types come out right, with TypeScript 6's defaults for
 * what the app leaves out. TypeScript 5 resolves ES modules the `classic` way unless told
 * otherwise, which never looks in node_modules, and outside strict mode it drops `null`: both
 * give wrong types without an error.
 *
 * They are returned even when the app does set them, because rollup-plugin-dts ignores a whole
 * tsconfig over one option it doesn't know, such as one from a newer TypeScript.
 */
function resolveTypeDefaults(options: ts.CompilerOptions): ts.CompilerOptions {
    const { module = ts.ModuleKind.ESNext, strict = true } = options
    const isESModule = module >= ts.ModuleKind.ES2015 && module <= ts.ModuleKind.ESNext
    const defaultResolution = isESModule ? ts.ModuleResolutionKind.Bundler : undefined

    return { module, moduleResolution: options.moduleResolution ?? defaultResolution, strict }
}

/**
 * npm puts rollup-plugin-dts next to the app's own TypeScript, and from version 7 that has no
 * compiler API. Hand the plugin the copy typed-bridge depends on, before it loads.
 */
async function loadDtsPlugin() {
    const pluginTypeScript = createRequire(require.resolve('rollup-plugin-dts')).resolve('typescript')
    require.cache[pluginTypeScript] = require.cache[require.resolve('typescript')]

    return (await import('rollup-plugin-dts')).default
}

export default async function build(src = '', dest = '') {
    const dts = await loadDtsPlugin()

    const bundle = await rollup({
        input: src,
        plugins: [dts({ respectExternal: false, compilerOptions: resolveCompilerOptions(src) })],
        onwarn(warning, warn) {
            if (warning.code === 'UNRESOLVED_IMPORT') return
            warn(warning)
        }
    })

    await bundle.write({
        file: dest,
        format: 'es'
    })
}
