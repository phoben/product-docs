export type Lifecycle = 'draft' | 'active' | 'retired';
export type Freshness = 'current' | 'possibly_stale' | 'stale';
export type Verification = 'passed' | 'failed' | 'blocked' | 'not_run';
export interface TextReference { file: string; block_id: string }
export interface Diagnostic { code: string; file: string; location: string; message: string }
export interface EntityRecord { id: string; kind: string; file: string; value: Record<string, unknown> }
export interface MarkdownBlock { id: string; file: string; text: string; line: number }
export interface PackageValidation {
  valid: boolean;
  diagnostics: Diagnostic[];
  entities: Map<string, EntityRecord>;
  blocks: Map<string, MarkdownBlock>;
}
