import express from 'express'

// Not re-exported as `default as express`: Node can't see that name from an ES module
export { express }
export { Application, Express, NextFunction, Request, Response, Router } from 'express'
export { createBridge, onShutdown } from './bridge'
export type { CreateBridgeOptions } from './bridge'
export { config as tbConfig } from './config'
export { badRequest, BridgeError, forbidden, notFound, statusOf } from './error'
export { createMiddleware } from './middleware'
export type { AuthIdentity, Middleware } from './middleware'
export { mountMCP } from './mcp'
export type { MCPOptions } from './mcp'
export type { MCPAuth, MCPResource } from './mcp/auth'
export { defineBridge, defineEntry, getTools, handleToolCall, isToolMode, TOOL_MODES } from './tools'
export type {
    Bridge,
    BridgeEntries,
    BridgeEntry,
    ExtractHandlers,
    GetToolsOptions,
    HandleToolCallOptions,
    LLMToolFormat,
    ToolCall,
    ToolAnnotations,
    ToolMode,
    ToolSurface
} from './tools'
export { z } from 'zod'
