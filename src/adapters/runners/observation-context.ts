import { validSources } from './common.ts';

export interface RuntimeContext {
  role: string;
  configuration: string;
  sources: Record<string, string>;
}

export interface ObservationExecution extends RuntimeContext {
  scope: string;
  assertions: { step_id: string; assertion_id: string }[];
}

export type ObservationBlock = 'RUNTIME_CONTEXT_UNAVAILABLE' | 'STALE_EVIDENCE'
  | 'ROLE_MISMATCH' | 'CONFIGURATION_MISMATCH' | 'SOURCE_MISMATCH';

export function runtimeContextMismatch(value: unknown, expected: RuntimeContext): ObservationBlock | undefined {
  if (!value || typeof value !== 'object' || !('observation_context' in value)) return 'RUNTIME_CONTEXT_UNAVAILABLE';
  const context = value.observation_context as Partial<RuntimeContext> | null;
  if (!context || typeof context.role !== 'string' || typeof context.configuration !== 'string') return 'RUNTIME_CONTEXT_UNAVAILABLE';
  if (context.role !== expected.role) return 'ROLE_MISMATCH';
  if (context.configuration !== expected.configuration) return 'CONFIGURATION_MISMATCH';
  if (!context.sources || typeof context.sources !== 'object' || Array.isArray(context.sources)
    || !validSources(expected.sources, context.sources)) return 'SOURCE_MISMATCH';
}

export function checkRuntimeBuild(value: unknown, field: string) {
  const version = value && typeof value === 'object' && Object.hasOwn(value, field)
    ? (value as Record<string, unknown>)[field] : null;
  return typeof version === 'string' ? version : null;
}
