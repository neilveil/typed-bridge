import { IncomingHttpHeaders } from 'node:http'
import { Request } from 'express'
import { z } from 'zod'
import { config } from '../config'
import { BridgeError, hasWrongTag, toOneLine, toPublicError } from '../error'
import { getOwn } from '../helpers'
import { AuthIdentity, runMiddlewaresForTool, ToolCaller } from '../middleware'
import { runScript } from './script'

// MCP's behaviour hints for a tool. Clients use them to decide what to auto-approve and what to
// confirm, so set `readOnlyHint` only on entries that change nothing.
export type ToolAnnotations = {
    // The tool changes nothing. Only these entries are callable from tool_script.
    readOnlyHint?: boolean
    // A write may destroy or overwrite data (only meaningful when not read-only)
    destructiveHint?: boolean
    // Repeating a call with the same args has no further effect
    idempotentHint?: boolean
    // The tool reaches outside this app (the web, third-party APIs)
    openWorldHint?: boolean
}

export type BridgeEntry = {
    handler: (...args: any[]) => Promise<any>
    // Optional so `defineBridge` can be used purely for auto-validation, without MCP/LLM metadata
    description?: string
    // A human-readable name, shown by MCP clients instead of the tool name
    title?: string
    annotations?: ToolAnnotations
    args?: z.ZodType
    res: z.ZodType
    // Exposed as an MCP tool by default. Set `false` to hide a handler from MCP clients.
    mcp?: boolean
    // Exposed as an LLM tool by default. Set `false` to hide a handler from LLM tool calling.
    llm?: boolean
}

export type BridgeEntries = Record<string, BridgeEntry>

export type ExtractHandlers<T extends BridgeEntries> = {
    [K in keyof T]: T[K] extends { handler: infer H } ? H : never
}

export type Bridge = Record<string, (...args: any[]) => Promise<any>>

export const LLM_TOOL_FORMATS = ['openai', 'anthropic', 'json-schema'] as const

export type LLMToolFormat = (typeof LLM_TOOL_FORMATS)[number]

export function isLLMToolFormat(value: string): value is LLMToolFormat {
    return (LLM_TOOL_FORMATS as readonly string[]).includes(value)
}

// How tools are presented to an AI surface:
//  - 'attach_all'  → every eligible entry is attached as its own tool
//  - 'on_demand'   → the model gets the 3 meta-tools and discovers the rest
export const TOOL_MODES = ['attach_all', 'on_demand'] as const

export type ToolMode = (typeof TOOL_MODES)[number]

export function isToolMode(value: string): value is ToolMode {
    return (TOOL_MODES as readonly string[]).includes(value)
}

// Which visibility flag governs a given surface
export type ToolSurface = 'llm' | 'mcp'

// An entry is exposed to a surface unless it explicitly opts out via its flag. Anything that
// isn't shaped like an entry (an inherited Object.prototype member reached by name) is not
// an entry at all, so it is never visible.
export function isEntryVisible(entry: BridgeEntry | undefined, surface: ToolSurface): entry is BridgeEntry {
    if (typeof entry?.handler !== 'function') return false
    return surface === 'mcp' ? entry.mcp !== false : entry.llm !== false
}

// Names the tool that was asked for, so a surface can tell a call to a tool that doesn't
// exist (a protocol error on MCP) from a missing tool named inside tool_use or a script
export class ToolNotFoundError extends BridgeError {
    readonly toolName: string

    constructor(toolName: string) {
        super(`Tool not found: ${toolName}`, 404)
        this.toolName = toolName
    }
}

export const toolNotFound = (name: string): ToolNotFoundError => new ToolNotFoundError(name)

export interface ToLLMToolsOptions {
    format?: LLMToolFormat
    includeResponse?: boolean
    surface?: ToolSurface
}

export interface GetToolsOptions {
    toolMode?: ToolMode
    format?: LLMToolFormat
    surface?: ToolSurface
    includeResponse?: boolean
}

export interface HandleToolCallOptions {
    context?: unknown
    surface?: ToolSurface
    // The Express request the call came in on. Middlewares then see that request, with `path`
    // set to the entry name and `body` to the arguments. MCP passes its own; an LLM loop may
    // pass its `req`, or just `headers`
    req?: Request
    // Headers for the middleware chain when there is no `req` (e.g. `req.headers`)
    headers?: IncomingHttpHeaders
    // The verified caller, written into `context.auth` after the middleware chain. MCP sets it
    // from its bearer check; an LLM loop leaves it unset
    auth?: AuthIdentity
    // The mode the tool list was built with. Default 'attach_all', where the discovery tools
    // (tool_search, tool_describe, tool_use) are refused; a loop that lists them with
    // `getTools(…, { toolMode: 'on_demand' })` passes 'on_demand' here too.
    toolMode?: ToolMode
}

export interface ToolCall {
    name: string
    arguments: Record<string, unknown>
}

export function defineBridge<T extends BridgeEntries>(entries: T): ExtractHandlers<T> {
    // No prototype, so a lookup by a caller-supplied name can only ever find a registered handler
    const bridge: Bridge = Object.create(null)

    // Each wire name seen so far, with the entry that claimed it
    const wireNameOwners = new Map<string, string>()

    for (const [key, entry] of Object.entries(entries)) {
        // An entry hidden from both surfaces is never a tool, so it can use any name
        if (isEntryVisible(entry, 'mcp') || isEntryVisible(entry, 'llm')) {
            const wireName = toWireName(key)

            // Reserved: these names drive the on_demand discovery flow. An entry using one
            // would be shadowed by the meta-tool in handleToolCall and never reachable by name.
            if (isMetaToolName(wireName))
                throw new Error(`Entry name "${key}" is reserved for a meta-tool — rename the entry.`)

            // 'user.fetch' and 'user_fetch' would both be listed as user_fetch, and only one of
            // them could ever be called
            const owner = wireNameOwners.get(wireName)
            if (owner)
                throw new Error(
                    `Entries "${owner}" and "${key}" are both listed as the tool "${wireName}" — rename one.`
                )
            wireNameOwners.set(wireName, key)
        }

        bridge[key] = async (...handlerArgs: any[]) => {
            if (entry.args) handlerArgs[0] = parseArgs(entry.args, handlerArgs[0])
            return entry.handler(...handlerArgs)
        }
    }

    // The mapped handler type can't be derived from a loop, so the compiler needs telling
    return bridge as ExtractHandlers<T>
}

// JSON has no date type, so a `z.date()` arg can only arrive as a string over HTTP, MCP or an
// LLM tool call, and the listed schema promises an ISO 8601 string. Honour that promise: on a
// failed parse, convert each ISO string Zod refused as "expected date", then parse once more.
// The second parse throws the real error if anything else is still wrong.
function parseArgs(schema: z.ZodType, input: unknown): unknown {
    const firstPass = schema.safeParse(input)
    if (firstPass.success) return firstPass.data

    const converted = convertDateStrings(input, firstPass.error.issues)
    if (converted === input) throw firstPass.error

    return schema.parse(converted)
}

// What `z.date()` is listed as: a date-time, with or without an offset, or a bare date
const ISO_DATE_STRING = z.union([z.iso.datetime({ offset: true, local: true }), z.iso.date()])

// Zod takes long to refuse a value: a body full of missing dates held up the server for twice as
// long when every one of them was put to it
const isISODateString = (value: unknown): boolean =>
    typeof value === 'string' && ISO_DATE_STRING.safeParse(value).success

function convertDateStrings(input: unknown, issues: readonly z.core.$ZodIssue[]): unknown {
    // Holds the input, so a date that is the whole input is replaced like one inside it
    const root = { input }

    // Every container on the way to a date is copied the first time it is met: the caller's own
    // args never change, and an array of 50,000 dates is copied once rather than 50,000 times
    const copies = new Map<object, object>()
    const copyOf = (container: object): object => {
        const copy = copies.get(container) ?? (Array.isArray(container) ? [...container] : { ...container })
        copies.set(container, copy)
        return copy
    }

    for (const path of dateRepairOf(issues, ['input'], root).paths) {
        let source: object = root
        let copy = copyOf(root)
        for (const key of path.slice(0, -1)) {
            source = Reflect.get(source, key)
            Reflect.set(copy, key, copyOf(source))
            copy = copyOf(source)
        }
        Reflect.set(copy, path[path.length - 1], new Date(String(valueAt(root, path))))
    }

    return copies.size ? Reflect.get(copyOf(root), 'input') : input
}

type DateRepair = { paths: PropertyKey[][]; issuesLeft: number }

// Where Zod wanted a date and got an ISO string, and how many issues are left once those are
// converted. Only the closest variant of a failed union is repaired, because another one may want
// the same field as a string. Of two that come as close, the one with more dates knows more of
// what was sent. A variant's issues are relative to the union's own path.
function dateRepairOf(
    issues: readonly z.core.$ZodIssue[],
    parentPath: readonly PropertyKey[],
    root: unknown
): DateRepair {
    const repairs = issues.map((issue): DateRepair => {
        const path = [...parentPath, ...issue.path]

        if (issue.code === 'invalid_union') {
            const [closest] = issue.errors
                .map(variant => ({ ...dateRepairOf(variant, path, root), wrongTag: hasWrongTag(variant) }))
                .sort(
                    (a, b) =>
                        Number(a.wrongTag) - Number(b.wrongTag) ||
                        a.issuesLeft - b.issuesLeft ||
                        b.paths.length - a.paths.length
                )
            if (closest) return closest
        }

        const wantsDate = issue.code === 'invalid_type' && issue.expected === 'date'
        return wantsDate && isISODateString(valueAt(root, path))
            ? { paths: [path], issuesLeft: 0 }
            : { paths: [], issuesLeft: 1 }
    })

    return {
        paths: repairs.flatMap(repair => repair.paths),
        issuesLeft: repairs.reduce((total, repair) => total + repair.issuesLeft, 0)
    }
}

const isIndexable = (value: unknown): value is Record<PropertyKey, unknown> =>
    typeof value === 'object' && value !== null

const valueAt = (input: unknown, path: readonly PropertyKey[]): unknown =>
    path.reduce<unknown>((value, key) => (isIndexable(value) ? Reflect.get(value, key) : undefined), input)

/**
 * Bundle an entry's schema and handler into a single, self-contained object.
 * Purely a typing helper — it returns its input unchanged at runtime — but it
 * infers the handler's argument type from `args` and checks the return against
 * `res`, so you never write `z.infer<typeof ...>`. `context` stays `any` so you
 * can annotate it with your own named context type inline.
 */
export function defineEntry<A extends z.ZodType, R extends z.ZodType>(entry: {
    description?: string
    title?: string
    annotations?: ToolAnnotations
    args: A
    res: R
    mcp?: boolean
    llm?: boolean
    handler: (args: z.infer<A>, context: any) => Promise<z.infer<R>>
}): {
    description?: string
    title?: string
    annotations?: ToolAnnotations
    args: A
    res: R
    mcp?: boolean
    llm?: boolean
    handler: (args: z.infer<A>, context: any) => Promise<z.infer<R>>
}
export function defineEntry<R extends z.ZodType>(entry: {
    description?: string
    title?: string
    annotations?: ToolAnnotations
    res: R
    mcp?: boolean
    llm?: boolean
    handler: (args: undefined, context: any) => Promise<z.infer<R>>
}): {
    description?: string
    title?: string
    annotations?: ToolAnnotations
    res: R
    mcp?: boolean
    llm?: boolean
    handler: (args: undefined, context: any) => Promise<z.infer<R>>
}
// `any` is required here: an overload implementation signature must be `any`, and the
// handler's `context: any` is what lets callers annotate it inline (e.g. `_ctx: context.user`) —
// a narrower declared type like `unknown` would reject that annotation.
export function defineEntry(entry: any): any {
    return entry
}

// The parts of a generated JSON Schema this file reads
type JSONSchema = {
    type?: string
    properties?: Record<string, JSONSchema>
    required?: string[]
    allOf?: JSONSchema[]
    anyOf?: JSONSchema[]
    oneOf?: JSONSchema[]
    $ref?: string
    $defs?: Record<string, JSONSchema>
    [keyword: string]: any
}

type ObjectSchema = JSONSchema & { type: 'object' }

// A tool's args are what the model sends, so they're listed in input mode: a `.default()`
// field is optional there, as Zod treats it when parsing
export function toToolInputSchema(args?: z.ZodType): ObjectSchema {
    if (!args) return { type: 'object', properties: {}, additionalProperties: false }

    const schema = rootObjectOf(args)
    // OpenAI refuses a whole request when one tool has no `properties`, and a record lists none
    return { ...schema, properties: schema.properties ?? {} }
}

// MCP needs an object root, and Anthropic and OpenAI refuse a whole request when one tool has
// `anyOf`, `oneOf` or `allOf` at its root, so a union or an intersection is listed as one flat
// object with every variant's fields. Zod still checks the real schema when the tool is called.
function rootObjectOf(args: z.ZodType): ObjectSchema {
    const schema: JSONSchema = schemaToJSONSchema(args, 'input')
    if (isObjectSchema(schema)) return schema

    // Converted again as a field, because a recursive schema refers to itself as the root ('#').
    // That would be the merged object below, which leaves out everything that isn't one.
    const { properties = {}, $defs }: JSONSchema = schemaToJSONSchema(z.object({ args }), 'input')
    const objectSchema = mergeObjects(objectVariantsOf(properties.args, $defs ?? {}), 'anyOf')
    // `z.any()` and the like, which JSON Schema has no fields for: the entry does take arguments
    if (!objectSchema) return { type: 'object' }

    return withDefinitions(objectSchema, $defs)
}

// The object shapes a value of `schema` can take. Anything else in a union (a null, a string) can't
// be a tool's arguments, so it is left out.
function objectVariantsOf(schema: JSONSchema | undefined, $defs: Record<string, JSONSchema>): ObjectSchema[] {
    if (!schema) return []
    if (schema.$ref) return objectVariantsOf($defs[definitionNameOf(schema.$ref)], $defs)
    if (isObjectSchema(schema)) return [schema]

    if (schema.allOf) {
        const parts = schema.allOf.flatMap(part => mergeObjects(objectVariantsOf(part, $defs), 'anyOf') ?? [])
        const merged = mergeObjects(parts, 'allOf')
        return merged ? [merged] : []
    }

    return (schema.anyOf ?? schema.oneOf ?? []).flatMap(variant => objectVariantsOf(variant, $defs))
}

const isObjectSchema = (schema: JSONSchema): schema is ObjectSchema => schema.type === 'object'

// One object with the fields of them all. The parts of an intersection ('allOf') each require
// their own fields; a union ('anyOf') requires only what every variant does.
function mergeObjects(schemas: ObjectSchema[], combine: 'allOf' | 'anyOf'): ObjectSchema | undefined {
    if (schemas.length < 2) return schemas[0]

    const keys = [...new Set(schemas.flatMap(schema => Object.keys(schema.properties ?? {})))]

    const fieldOf = (key: string): JSONSchema => {
        const fields = schemas.flatMap(({ properties = {} }) =>
            Object.hasOwn(properties, key) ? [properties[key]] : []
        )
        // Listed once when the schemas describe it the same way
        const distinct = [...new Map(fields.map(field => [JSON.stringify(field), field])).values()]
        return distinct.length === 1 ? distinct[0] : { [combine]: distinct }
    }

    const isRequired = (key: string): boolean => {
        const requiresKey = (schema: ObjectSchema) => schema.required?.includes(key) ?? false
        return combine === 'allOf' ? schemas.some(requiresKey) : schemas.every(requiresKey)
    }

    const required = keys.filter(isRequired)

    return {
        type: 'object',
        properties: Object.fromEntries(keys.map(key => [key, fieldOf(key)])),
        ...(required.length ? { required } : {})
    }
}

// One schema inside an entry's `args` or `res`, next to the JSON Schema generated for it
type SchemaNode = { zodSchema: z.core.$ZodTypes; jsonSchema: z.core.JSONSchema.BaseSchema }

// `io` picks which side of a transform the schema describes: 'input' for what a caller sends
// (args), 'output' for what a handler returns (res). `adjust` may change each node in place.
export function schemaToJSONSchema(
    schema: z.ZodType,
    io: 'input' | 'output' = 'output',
    adjust?: (node: SchemaNode) => void
): JSONSchema {
    const jsonSchema: any = z.toJSONSchema(schema, {
        io,
        unrepresentable: 'any',
        override: node => {
            // z.date() is unrepresentable in JSON Schema — emit ISO 8601 string
            if (node.zodSchema._zod.def.type === 'date') {
                node.jsonSchema.type = 'string'
                node.jsonSchema.format = 'date-time'
            }

            // Zod copies `.meta({ id })` here after naming the definition by it. Ajv refuses to
            // compile a schema with that keyword, and a client may then show no tool at all.
            delete node.jsonSchema.id

            adjust?.(node)
        }
    })

    delete jsonSchema['$schema']

    return inlineRoot(jsonSchema)
}

// Zod lists a schema with an id as a reference to its definition, also where that is the whole
// schema. A tool needs an object there, and without one a result isn't stripped to `res` either.
function inlineRoot(schema: JSONSchema): JSONSchema {
    const { $ref, $defs, ...rest } = schema
    const definition = $ref && $defs?.[definitionNameOf($ref)]
    if (!definition) return schema

    return inlineRoot(withDefinitions({ ...definition, ...rest }, $defs))
}

// Recursive and shared schemas are listed once, next to the root, if a field refers to them
const withDefinitions = <T extends JSONSchema>(schema: T, $defs: JSONSchema['$defs']): T =>
    JSON.stringify(schema).includes('"$ref":"#/$defs/') ? { ...schema, $defs } : schema

// A reference is a JSON Pointer, which writes a slash in a name as `~1`, and `~` as `~0`
const definitionNameOf = ($ref: string): string =>
    $ref.replace('#/$defs/', '').replaceAll('~1', '/').replaceAll('~0', '~')

// Read on every structured call, and an entry's `res` never changes
const outputSchemas = new WeakMap<z.ZodType, { schema: ObjectSchema | undefined }>()

/**
 * What an MCP client may validate a result against, or undefined when the result goes out as
 * text alone. MCP's `structuredContent` must be an object, so an array, a union or a `res` that
 * accepts `undefined` doesn't qualify. Neither does a `res` with a transform: the handler
 * returns the transformed value, and parsing that with `res` would transform it twice.
 */
export function toToolOutputSchema(res: z.ZodType): ObjectSchema | undefined {
    const known = outputSchemas.get(res)
    if (known) return known.schema

    let hasTransform = false
    const jsonSchema: JSONSchema = schemaToJSONSchema(res, 'output', node => {
        const { type } = node.zodSchema._zod.def
        if (type === 'pipe' || type === 'transform') hasTransform = true

        keepSharedRules(node)
    })

    const schema = isObjectSchema(jsonSchema) && !hasTransform && !acceptsUndefined(res) ? jsonSchema : undefined
    outputSchemas.set(res, { schema })

    return schema
}

// Clients check a result again with their own JSON Schema validator, which reads some rules
// differently from Zod. It would refuse a result Zod accepted, and one regex it can't compile
// hides every tool. So outputSchema lists only the rules both sides read the same way; `res`
// itself is still checked in full on the server.
function keepSharedRules({ zodSchema, jsonSchema }: SchemaNode): void {
    const { def } = zodSchema._zod

    switch (def.type) {
        case 'string':
        case 'template_literal':
            // Regex flags are lost, formats differ, and an emoji is two characters to Zod below
            // 4.5, which an app may bring, but one to a validator, so only `maxLength` is safe
            delete jsonSchema.pattern
            delete jsonSchema.allOf
            delete jsonSchema.format
            delete jsonSchema.minLength
            break

        case 'number':
            // In floating point 19.99 is no multiple of 0.01. Zod allows for that.
            delete jsonSchema.multipleOf
            break

        case 'object':
            // JSON has no `undefined`: a key that may hold one can be missing
            jsonSchema.required = jsonSchema.required?.filter(key => !acceptsUndefined(def.shape[key]))
            if (!jsonSchema.required?.length) delete jsonSchema.required

            // Each side of an intersection would refuse the other side's fields
            if (jsonSchema.additionalProperties === false) delete jsonSchema.additionalProperties
            break

        case 'record':
            // Keys are always strings in JSON, also where Zod takes them as numbers
            delete jsonSchema.propertyNames
            delete jsonSchema.patternProperties
            if (acceptsUndefined(def.valueType)) delete jsonSchema.required
            break

        case 'array':
            // JSON writes an undefined item as null
            if (acceptsUndefined(def.element)) delete jsonSchema.items
            break

        case 'tuple':
            // `items` means every item in older drafts, and only the rest in newer ones
            delete jsonSchema.prefixItems
            delete jsonSchema.items
            break

        case 'union':
            // Variants told apart by a rule dropped above would both match, and `oneOf` allows one
            if (jsonSchema.oneOf) jsonSchema.anyOf = jsonSchema.oneOf
            delete jsonSchema.oneOf
            break
    }
}

function acceptsUndefined(schema: z.core.$ZodType): boolean {
    try {
        return z.core.safeParse(schema, undefined).success
    } catch {
        // An async or throwing refinement got as far as running, so nothing is sure: promise less
        return true
    }
}

// --- Wire names ---

// The name a tool is listed and called by on MCP and LLM surfaces. The Anthropic and OpenAI APIs
// refuse a whole request when one tool name has anything but letters, digits, `_` and `-`, so
// 'user.fetch' is listed as 'user_fetch'. HTTP routes and middleware patterns keep the entry key.
export const toWireName = (entryKey: string): string => entryKey.replace(/[^a-zA-Z0-9_-]/g, '_')

/**
 * The entry a tool call on `surface` names, by its wire name or its entry key, or a "Tool not
 * found" error. An exact key wins, so an app that never used dots keeps working unchanged. Only
 * the surface's own entries are searched: a hidden one can't stand in front of a visible one.
 */
export function visibleEntry(
    entries: BridgeEntries,
    name: string,
    surface: ToolSurface
): { entryKey: string; entry: BridgeEntry } {
    const exact = getOwn(entries, name)
    if (isEntryVisible(exact, surface)) return { entryKey: name, entry: exact }

    for (const [entryKey, entry] of Object.entries(entries))
        if (toWireName(entryKey) === name && isEntryVisible(entry, surface)) return { entryKey, entry }

    throw toolNotFound(name)
}

// --- Direct tool generation (attach all tools to LLM) ---

export function toLLMTools(entries: BridgeEntries, options?: ToLLMToolsOptions) {
    const format = options?.format || 'openai'
    const includeResponse = options?.includeResponse || false
    const surface = options?.surface || 'llm'

    // Guard against invalid formats slipping in via casts (e.g. from query params)
    if (!isLLMToolFormat(format))
        throw new Error(`Invalid LLM tool format: ${format}. Expected one of ${LLM_TOOL_FORMATS.join(', ')}`)

    const tools: unknown[] = []

    for (const [key, entry] of Object.entries(entries)) {
        if (!isEntryVisible(entry, surface)) continue

        const name = toWireName(key)
        const description = entry.description
        const parameters = toToolInputSchema(entry.args)

        let response: unknown
        if (includeResponse) response = schemaToJSONSchema(entry.res)

        switch (format) {
            case 'openai':
                tools.push({
                    type: 'function',
                    function: { name, description, parameters, ...(response ? { response } : {}) }
                })
                break

            case 'anthropic':
                tools.push({
                    name,
                    description,
                    input_schema: parameters,
                    ...(response ? { output_schema: response } : {})
                })
                break

            case 'json-schema':
                tools.push({ name, description, parameters, ...(response ? { response } : {}) })
                break

            default: {
                const exhaustiveCheck: never = format
                throw new Error(`Unhandled LLM tool format: ${exhaustiveCheck}`)
            }
        }
    }

    return tools
}

// --- Meta-tools (tool_search → tool_describe → tool_use, plus tool_script) ---

// The shape every meta-tool is authored in, before it's reshaped per surface. `title` and
// `annotations` reach MCP only: the LLM APIs reject fields they don't know.
export type MetaToolDef = {
    name: string
    title: string
    description: string
    annotations: ToolAnnotations
    parameters: { type: 'object'; properties: Record<string, JSONValue>; required?: string[] }
}

// Plain JSON, which is all a tool schema may contain on any surface
type JSONValue = string | number | boolean | null | JSONValue[] | { [key: string]: JSONValue }

// Discovery reads the entry table and nothing else
const DISCOVERY_ANNOTATIONS: ToolAnnotations = { readOnlyHint: true, idempotentHint: true, openWorldHint: false }

export function getMetaTools(options?: { format?: LLMToolFormat; surface?: ToolSurface }): unknown[] {
    return formatMetaTools(metaToolDefs(options?.surface || 'llm', 'on_demand'), options?.format || 'openai')
}

/**
 * The meta-tools a mode lists: the three discovery tools in 'on_demand' only, plus
 * `tool_script` in both when it is enabled for the surface.
 */
export function metaToolDefs(surface: ToolSurface, toolMode: ToolMode): MetaToolDef[] {
    const scriptTools = scriptToolDefs(surface, toolMode)

    return toolMode === 'on_demand' ? [...discoveryToolDefs(), ...scriptTools] : scriptTools
}

function discoveryToolDefs(): MetaToolDef[] {
    const searchTool: MetaToolDef = {
        name: 'tool_search',
        title: 'Search tools',
        description:
            'Search for available tools by keyword. Returns matching tool names and descriptions. Use tool_describe to get the full schema before calling tool_use.',
        annotations: DISCOVERY_ANNOTATIONS,
        parameters: {
            type: 'object',
            properties: {
                query: {
                    type: 'string',
                    description: 'Case-insensitive search query matched against tool names and descriptions'
                }
            }
        }
    }

    const describeTool: MetaToolDef = {
        name: 'tool_describe',
        title: 'Describe a tool',
        description:
            'Get the full input and output schema for a tool. Call this after tool_search and before tool_use.',
        annotations: DISCOVERY_ANNOTATIONS,
        parameters: {
            type: 'object',
            properties: {
                name: {
                    type: 'string',
                    description: 'The tool name returned by tool_search (e.g., "user_fetch")'
                }
            },
            required: ['name']
        }
    }

    // Not read-only: it runs whichever entry it names, writes included, so a client must not
    // treat it as safe to auto-approve
    const useTool: MetaToolDef = {
        name: 'tool_use',
        title: 'Use a tool',
        description:
            'Execute a tool by name. Use tool_search and tool_describe first to discover tools and their schemas.',
        annotations: { readOnlyHint: false, openWorldHint: false },
        parameters: {
            type: 'object',
            properties: {
                name: {
                    type: 'string',
                    description: 'The tool name to execute'
                },
                arguments: {
                    type: 'object',
                    description: 'Arguments matching the input schema from tool_describe'
                }
            },
            required: ['name']
        }
    }

    return [searchTool, describeTool, useTool]
}

/**
 * `tool_script`, ready to append to whichever list the caller is building — empty when the
 * sandbox is disabled or off this surface.
 *
 * Unlike the three discovery tools, this one belongs to both modes. It is not a way to find
 * tools; it is the only way past `maxToolOutputChars`, and `attach_all` callers hit that cap
 * on exactly the same entries. It can only call read-only entries, so it is read-only too.
 */
export function scriptToolDefs(surface: ToolSurface, toolMode: ToolMode): MetaToolDef[] {
    // Opt-in via config.script.enabled, and only on the configured surfaces.
    if (!config.script.enabled || !config.script.surfaces.includes(surface)) return []

    return [
        {
            name: 'tool_script',
            title: 'Run a script over read-only tools',
            description: scriptToolDescription(toolMode),
            annotations: { readOnlyHint: true, openWorldHint: false },
            parameters: {
                type: 'object',
                properties: {
                    code: {
                        type: 'string',
                        description:
                            'JavaScript to run. May use `await callTool(name, args)` and should `return` a small value.'
                    }
                },
                required: ['code']
            }
        }
    ]
}

// The discovery sentence has to match the mode: in attach_all, tool_search and tool_describe
// are not listed, so naming them would send the model after tools it cannot call.
function scriptToolDescription(toolMode: ToolMode): string {
    const discovery =
        toolMode === 'on_demand'
            ? 'Discover tool names and schemas with tool_search and tool_describe first.'
            : 'Use the names and schemas of the read-only tools listed alongside this one.'

    const { maxToolCalls } = config.script
    const budget = maxToolCalls > 0 ? ` At most ${maxToolCalls} callTool invocations per run.` : ''

    return (
        'Run a JavaScript snippet in a sandbox to process data across multiple tools in one step. ' +
        'Inside the code you can `await callTool(name, args)` as many times as needed and `return` a value. ' +
        'Only read-only tools can be called. ' +
        'Tool results fetched here are NOT size-limited, so use this to fetch large data and ' +
        'filter/aggregate/join it down to the small result you actually need — only your returned value is ' +
        'sent back (and is size-limited). ' +
        discovery +
        budget +
        ' Example: ' +
        "`const users = await callTool('user_fetchAll', {}); return users.filter(u => u.active).length`"
    )
}

function formatMetaTools(tools: MetaToolDef[], format: LLMToolFormat): unknown[] {
    switch (format) {
        case 'openai':
            return tools.map(tool => ({
                type: 'function',
                function: { name: tool.name, description: tool.description, parameters: tool.parameters }
            }))

        case 'anthropic':
            return tools.map(tool => ({
                name: tool.name,
                description: tool.description,
                input_schema: tool.parameters
            }))

        case 'json-schema':
            return tools.map(tool => ({ name: tool.name, description: tool.description, parameters: tool.parameters }))

        default: {
            const exhaustiveCheck: never = format
            throw new Error(`Unhandled LLM tool format: ${exhaustiveCheck}`)
        }
    }
}

export function toolSearch(entries: BridgeEntries, query?: string, surface: ToolSurface = 'llm') {
    const visible: { name: string; description?: string }[] = []
    // The dotted key too, so a query written either way ('user.fetch', 'user_fetch') matches
    const entryKeys = new Map<string, string>()

    for (const [key, entry] of Object.entries(entries)) {
        if (!isEntryVisible(entry, surface)) continue
        visible.push({ name: toWireName(key), description: entry.description })
        entryKeys.set(toWireName(key), key)
    }

    const q = query?.trim().toLowerCase()
    if (!q) return visible

    // Tokenize the query so natural, multi-word searches still match. A plain substring
    // match fails on queries like "views analytics last 3 days" because the whole phrase is
    // never a contiguous substring of any tool. Instead we score each tool by how many query
    // tokens appear in its name/description, with a big boost for a full-phrase hit, and
    // return only matching tools ranked best-first.
    //
    // Single-character tokens (stray punctuation splits, lone digits like "3") are dropped:
    // they match almost everything and only add noise to results the model has to sift through.
    const tokens = q.split(/[^a-z0-9]+/).filter(token => token.length > 1)

    return visible
        .map(tool => {
            const name = `${tool.name} ${entryKeys.get(tool.name) ?? ''}`.toLowerCase()
            const description = (tool.description || '').toLowerCase()
            const haystack = `${name} ${description}`

            // A full-phrase hit dominates; name hits outweigh description hits so the most
            // on-point tools rank above ones that only mention a token in passing.
            const phraseScore = haystack.includes(q) ? 1000 : 0
            const tokenScore = tokens.reduce((score, token) => {
                if (name.includes(token)) return score + 3
                if (description.includes(token)) return score + 1
                return score
            }, 0)

            return { tool, score: phraseScore + tokenScore }
        })
        .filter(scored => scored.score > 0)
        .sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name))
        .map(scored => scored.tool)
}

export function toolDescribe(entries: BridgeEntries, name: string, surface: ToolSurface = 'llm') {
    const { entryKey, entry } = visibleEntry(entries, name, surface)

    return {
        name: toWireName(entryKey),
        description: entry.description,
        args: toToolInputSchema(entry.args),
        response: schemaToJSONSchema(entry.res)
    }
}

// What the caller was doing when the limit tripped. Enough to work out which recourse the
// model actually has, so the error can name it instead of guessing.
export type ToolOutputLimitContext = {
    entry?: BridgeEntry
    surface?: ToolSurface
    // Set when measuring a tool_script return value. The model is already in the sandbox, so
    // the answer is to reduce further there, not to reach for the sandbox again.
    fromScript?: boolean
}

/**
 * Serialize a tool result and enforce `tbConfig.maxToolOutputChars`. Oversized results
 * throw (instead of truncating to invalid JSON) so the model gets a loud failure it can act
 * on rather than a silently shortened payload it cannot detect. Returns the serialized JSON
 * (callers may discard it; it's used only to measure).
 */
export function enforceToolOutputLimit(result: unknown, limitContext?: ToolOutputLimitContext): string {
    const serialized = JSON.stringify(result) ?? ''
    enforceOutputLength(serialized.length, limitContext)

    return serialized
}

// The same for a result whose length as JSON is known already
export function enforceOutputLength(length: number, limitContext?: ToolOutputLimitContext): void {
    const limit = config.maxToolOutputChars
    if (limit <= 0 || length <= limit) return

    const subject = limitContext?.fromScript ? 'Script return value' : 'Result'

    throw new BridgeError(`${subject} too large (${length} chars, limit ${limit}). ${describeRecourse(limitContext)}`)
}

/**
 * Name the way out that actually exists for this caller.
 *
 * A fixed "narrow the query" string is wrong whenever the entry declares no `args` — there is
 * nothing to narrow, so the model invents parameters, fails validation, retries, and ends up
 * answering from nothing. When no recourse exists, say so and point at the operator instead of
 * sending the model round the loop again.
 */
function describeRecourse(limitContext?: ToolOutputLimitContext): string {
    if (limitContext?.fromScript)
        return 'Reduce it further inside the script — aggregate, project fewer fields, or return a count.'

    // tool_script is listed in both tool modes, so surface + config settle its availability, and
    // it can only call read-only entries
    const surface = limitContext?.surface || 'llm'
    const readOnly = limitContext?.entry?.annotations?.readOnlyHint === true
    if (readOnly && config.script.enabled && config.script.surfaces.includes(surface))
        return 'Retry with tool_script: fetch this inside the sandbox, where results are uncapped, and return only the reduced value.'

    // The error for an entry that may write already says not to call it again
    if (limitContext?.entry?.args)
        return readOnly
            ? 'Narrow the query with filters or pagination.'
            : 'If you need the data, read it with a narrower query.'

    const operator = readOnly
        ? 'raise tbConfig.maxToolOutputChars or enable tool_script'
        : 'raise tbConfig.maxToolOutputChars'
    return `This tool takes no arguments and cannot be narrowed. Ask the operator to ${operator}.`
}

export type ToolUseOptions = {
    // The entry being run and the surface it was called on. On 'mcp' its result is checked
    // against `res` and stripped to it; elsewhere they only word the errors.
    entry?: BridgeEntry
    surface?: ToolSurface
    // `false` skips the output cap for this call. Used by `tool_script`, where per-call results
    // stay inside the sandbox and only the script's final return is capped.
    enforceLimit?: boolean
}

// The single execution boundary: runs the middleware chain, then the handler, then checks its
// result. Every path that actually executes an entry (tool_use, direct call) goes through here,
// so middleware runs, `res` is applied and output is capped exactly once. Discovery
// (search/describe) never reaches here, so listing tools needs no auth.
export async function toolUse(
    bridge: Bridge,
    name: string,
    args: unknown,
    context?: unknown,
    caller: ToolCaller = {},
    options: ToolUseOptions = {}
) {
    const handler = getOwn(bridge, name)
    if (!handler) throw toolNotFound(name)

    const { entry, surface } = options

    // A `res` that can't be converted throws here, before the handler has changed anything
    const res = entry && surface === 'mcp' && toToolOutputSchema(entry.res) ? entry.res : undefined

    // Run the same pattern-matched middleware chain as HTTP. The caller-supplied context is
    // the base; middleware-derived context is merged on top (more authoritative), and it ends
    // with the verified `auth`, so the caller's context can't set that either.
    const { context: middlewareContext, finish } = await runMiddlewaresForTool(name, args, caller)
    const base = context && typeof context === 'object' ? context : {}
    const mergedContext = { ...base, ...middlewareContext }

    let errorStatus: number | undefined
    try {
        const result = await handler(args, mergedContext)
        return await toReturnedResult(name, result, res, options)
    } catch (error: unknown) {
        errorStatus = toPublicError(error).status
        throw error
    } finally {
        await finish(errorStatus)
    }
}

// What the caller gets of a result: checked against `res` where it applies, and within the cap
async function toReturnedResult(
    name: string,
    result: unknown,
    res: z.ZodType | undefined,
    { entry, surface, enforceLimit }: ToolUseOptions
): Promise<unknown> {
    try {
        const data = res ? await parseResult(name, res, result) : result
        if (enforceLimit !== false) enforceToolOutputLimit(data, { entry, surface })

        return data
    } catch (error: unknown) {
        if (entry?.annotations?.readOnlyHint === true) throw error

        // The handler ran, and it may have written something. A model that reads this as a
        // failed call tries again and writes it twice.
        const { message, status } = toPublicToolError(name, error)
        throw new BridgeError(
            `The call completed and must not be retried, but its result can't be returned: ${message}`,
            status,
            { cause: error }
        )
    }
}

// The result with exactly the fields `res` declares. A result that doesn't match means the
// handler broke its own contract, and a client checking it against outputSchema would refuse it.
async function parseResult(name: string, res: z.ZodType, result: unknown): Promise<unknown> {
    const parsed = await res.safeParseAsync(result)
    if (parsed.success) return parsed.data

    // Worded by the error policy, which lists the first few issues: Zod keeps one for every bad item
    if (config.logs.error)
        console.error(`MCP | ${name} :: result did not match res :: ${toOneLine(toPublicError(parsed.error).message)}`)

    throw new BridgeError('Result did not match the declared schema', 500, { cause: parsed.error })
}

export async function handleMetaToolCall(
    bridge: Bridge,
    entries: BridgeEntries,
    toolCall: ToolCall,
    context?: unknown,
    surface: ToolSurface = 'llm',
    caller: ToolCaller = {}
): Promise<unknown> {
    // The model wrote these, and nothing has checked them against the listed schema
    const args = toolCall.arguments ?? {}

    switch (toolCall.name) {
        case 'tool_search':
            return toolSearch(entries, args.query == null ? undefined : stringArgument(toolCall, 'query'), surface)

        case 'tool_describe':
            return toolDescribe(entries, stringArgument(toolCall, 'name'), surface)

        case 'tool_use': {
            const { entryKey, entry } = visibleEntry(entries, stringArgument(toolCall, 'name'), surface)

            return toolUse(bridge, entryKey, args.arguments || {}, context, caller, { entry, surface })
        }

        case 'tool_script': {
            // Respect the same gating as discovery: disabled or off-surface behaves as "not found".
            if (!config.script.enabled || !config.script.surfaces.includes(surface)) throw toolNotFound('tool_script')

            // The sandbox runs uncapped internally; only the final return value is limit-checked.
            return runScript(bridge, entries, args.code, { context, surface, caller })
        }

        default:
            throw toolNotFound(toolCall.name)
    }
}

function stringArgument(toolCall: ToolCall, key: string): string {
    const value = toolCall.arguments?.[key]
    if (typeof value !== 'string') throw new BridgeError(`${toolCall.name}: "${key}" must be a string`, 400)

    return value
}

// The meta-tool names are reserved; a tool call by any of these runs the discovery or
// sandbox flow, anything else is treated as a direct entry call.
export const META_TOOL_NAMES = ['tool_search', 'tool_describe', 'tool_use', 'tool_script'] as const

export function isMetaToolName(name: string): boolean {
    return (META_TOOL_NAMES as readonly string[]).includes(name)
}

/**
 * Build the tool list for a model, honoring the chosen mode:
 *  - 'attach_all'  → one tool per visible entry, plus `tool_script`
 *  - 'on_demand'   → `tool_search`, `tool_describe`, `tool_use`, plus `tool_script`
 *
 * `tool_script` appears in both because it is not a discovery tool. It is the way past
 * `maxToolOutputChars`, which applies identically in either mode — withholding it from
 * `attach_all` left that cap with no way through. It is off until `tbConfig.script.enabled`.
 */
export function getTools(entries: BridgeEntries, options?: GetToolsOptions): unknown[] {
    const toolMode = options?.toolMode || 'attach_all'
    const format = options?.format || 'openai'
    const surface = options?.surface || 'llm'

    if (toolMode === 'on_demand') return getMetaTools({ format, surface })

    return [
        ...toLLMTools(entries, { format, surface, includeResponse: options?.includeResponse }),
        ...formatMetaTools(metaToolDefs(surface, 'attach_all'), format)
    ]
}

/**
 * Execute whatever the model called, in either mode. Dispatches on the tool name:
 * a meta-tool name runs the discovery flow, anything else runs that entry directly.
 * Identical handler execution, validation, and output-limit enforcement either way.
 */
export async function handleToolCall(
    bridge: Bridge,
    entries: BridgeEntries,
    toolCall: ToolCall,
    options?: HandleToolCallOptions
): Promise<unknown> {
    try {
        return await dispatchToolCall(bridge, entries, toolCall, options)
    } catch (error: unknown) {
        throw toPublicToolError(toolCall.name, error)
    }
}

async function dispatchToolCall(
    bridge: Bridge,
    entries: BridgeEntries,
    toolCall: ToolCall,
    options?: HandleToolCallOptions
): Promise<unknown> {
    const surface = options?.surface || 'llm'
    const toolMode = options?.toolMode || 'attach_all'
    const context = options?.context
    const caller: ToolCaller = { req: options?.req, headers: options?.headers, auth: options?.auth }

    if (isMetaToolName(toolCall.name)) {
        // Only what the mode lists is callable: in attach_all every entry is already a tool of
        // its own, and tool_use there would be a second, unlisted way to run all of them
        if (!metaToolDefs(surface, toolMode).some(tool => tool.name === toolCall.name))
            throw toolNotFound(toolCall.name)

        return handleMetaToolCall(bridge, entries, toolCall, context, surface, caller)
    }

    // Direct entry call, by its wire name or its entry key: respect per-surface visibility.
    const { entryKey, entry } = visibleEntry(entries, toolCall.name, surface)

    // `toolUse` runs the middleware chain, applies `res` on MCP, and caps the result at
    // tbConfig.maxToolOutputChars, the only place output is unbounded. Discovery results
    // (tool_search / tool_describe) are deliberately left uncapped, and skip middleware, so a
    // blanket search can never deadlock the model's own recovery path.
    return toolUse(bridge, entryKey, toolCall.arguments || {}, context, caller, { entry, surface })
}

// What a model sees when a call fails, on MCP and in an app's own LLM loop alike: the text of
// a refusal or a validation failure, and a fixed message for anything else. The real error is
// logged here, the one place every AI surface passes through, and stays on `cause` for an app's
// own LLM loop. `cause` is not enumerable, so serializing the error never shows it.
export function toPublicToolError(name: string, error: unknown): BridgeError {
    const { status, message, kind } = toPublicError(error)

    if (config.logs.error) {
        if (kind === 'internal') console.error(`TOOL | ${name} ::`, error)
        // The caller's mistake, not a fault: one line, as on HTTP
        if (kind === 'validation') console.error(`REFUSED | ${name} :: ${status} ${toOneLine(message)}`)
    }

    return error instanceof BridgeError ? error : new BridgeError(message, status, { cause: error })
}
