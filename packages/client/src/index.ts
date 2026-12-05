export { close, createLogger, get, init, job, task } from './logger'
export { createSink } from './sink'
// The two allowlist building blocks, and nothing else from redact.ts. `headerAllowlist`
// *replaces* the default, so a caller who wants to add one header has to restate all seven —
// and a copy of a security default in user code is a copy that silently stops matching ours.
// `redactKeys` extends rather than replaces, so its default list needs no export.
export { DEFAULT_HEADER_ALLOWLIST, FORWARDING_HEADERS } from './redact'
export type {
  AuthTag,
  BatchConfig,
  BodyCapture,
  ConsoleConfig,
  ExpressMiddleware,
  Logger,
  LoggerOptions,
  LogMethod,
  LogOptions,
  McpCall,
  McpCapture,
  McpCaptureOptions,
  McpClientOptions,
  McpToolOptions,
  MiddlewareOptions,
  RedactOptions,
  RequestLike,
  Sink,
  SpoolConfig,
  WebSocketLike,
  WebSocketServerLike,
  WsClientOptions,
  WsOptions,
} from './types'
export type { Kind, Level, LogEntry } from '@logguber/shared'
