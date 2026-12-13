import { lstat, readFile } from 'node:fs/promises';
import { digest, knowledgeInstant, object } from '../../schema/knowledge.ts';
import { canonicalProjectPath } from '../paths.ts';
import { validCheckScope, type CheckScope } from '../orchestration/task-query.ts';

type Binding = {
  scope: string; role: string; purpose: string; language: string; product_version: string;
  revision: number; valid_at: string; known_at: string;
};
type Pin = { id: string; revision: number };
export type ImagePin = { id: string; path: string; sha256: string; label: string };
type DeliveryDecision = CheckScope & { bundleDigest: string; domain: string };
export type Item = { target: string; questions?: string[]; document: string; sha256: string; images: ImagePin[];
  decision?: DeliveryDecision };
export type Grant = Binding & { digest: string; records: Pin[]; items: Item[] };

const keys = ['scope', 'role', 'purpose', 'language', 'product_version', 'revision', 'valid_at', 'known_at'] as const;
const text = (value: unknown): value is string => typeof value === 'string' && value.trim() === value &&
  value.length > 0 && value.length <= 200 && !/[\x00-\x1f\x7f]/.test(value);
const positive = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const sha = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const instant = (value: unknown) => typeof value === 'string' && Number.isFinite(knowledgeInstant(value));
const binding = (raw: unknown): raw is Binding & Record<string, unknown> => object(raw) && keys.slice(0, 5).every(key => text(raw[key])) &&
  positive(raw.revision) && instant(raw.valid_at) && instant(raw.known_at);
const unique = <T>(items: T[]) => new Set(items).size === items.length;
const pin = (raw: unknown): raw is Pin => object(raw) && text(raw.id) && positive(raw.revision);
const mediaDirectory = 'docs/knowledge/media/';
function mediaPath(path: unknown): path is string {
  return typeof path === 'string' && path.startsWith(mediaDirectory) && /\.(?:png|jpg|jpeg|webp)$/i.test(path) &&
    path.slice(mediaDirectory.length).split('/').every(part =>
      text(part) && !part.endsWith('.') && !/[:\\<>"|?*]/.test(part));
}
const image = (raw: unknown): raw is ImagePin => object(raw) && text(raw.id) && text(raw.label) &&
  !/[<>\[\]]/.test(raw.label) && sha(raw.sha256) && mediaPath(raw.path);
const decision = (raw: unknown): raw is DeliveryDecision => {
  if (!object(raw)) return false;
  const { bundleDigest, domain, ...checks } = raw;
  return sha(bundleDigest) && text(domain) && validCheckScope(checks);
};
const item = (raw: unknown): raw is Item => object(raw) && text(raw.target) && text(raw.document) &&
  sha(raw.sha256) && Array.isArray(raw.images) && raw.images.every(image) && unique(raw.images.map(entry => entry.id)) &&
  (raw.questions === undefined || Array.isArray(raw.questions) && raw.questions.every(text)) &&
  (raw.decision === undefined || decision(raw.decision));
const grant = (raw: unknown): raw is Grant => object(raw) && binding(raw) && sha(raw.digest) &&
  Array.isArray(raw.records) && raw.records.every(pin) && unique(raw.records.map(entry => entry.id)) &&
  Array.isArray(raw.items) && raw.items.every(item) && unique(raw.items.map(entry => entry.target));

export const selectInput = '.product-docs/inputs/select.json';
const grantFile = '.product-docs/selection-grants.json';
const controlledGrantFile = '.product-docs/selection-grants-v2.json';

export async function readSelectionJson(root: string, file: string): Promise<unknown> {
  const path = await canonicalProjectPath(root, file);
  if (!(await lstat(path)).isFile()) throw new Error('不是普通文件');
  return JSON.parse(await readFile(path, 'utf8'));
}

export function selectionRequest(raw: unknown) {
  if (!object(raw) || !binding(raw) || !Array.isArray(raw.targets) || !raw.targets.length ||
      !raw.targets.every(text) || !unique(raw.targets)) return;
  if (Object.keys(raw).some(key => key !== 'targets' && !keys.some(field => field === key))) return;
  const fixed = Object.fromEntries(keys.map(key => [key, raw[key]])) as Binding;
  return { binding: fixed, targets: raw.targets as string[] };
}

function matchingGrants(grants: unknown[], request: Binding) {
  return grants.filter(value => object(value) && keys.every(key => value[key] === request[key]));
}

function findGrant(raw: unknown, request: Binding) {
  if (!object(raw) || !Array.isArray(raw.grants)) return;
  const matching = matchingGrants(raw.grants, request);
  if (matching.length !== 1 || !grant(matching[0])) return;
  const found = matching[0];
  const targets = found.items.flatMap(item => [item.target, ...item.questions ?? []]);
  if (!unique(targets)) return;
  const sets = new Map<string, string>();
  for (const entry of found.items) for (const image of entry.images) {
    const seal = digest(image);
    if (sets.has(image.id) && sets.get(image.id) !== seal) return;
    sets.set(image.id, seal);
  }
  return found;
}

export async function readSelectionGrant(root: string, request: Binding) {
  const optional = async (file: string) => {
    try { return await readSelectionJson(root, file); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  };
  const current = await optional(controlledGrantFile);
  const legacy = findGrant(await optional(grantFile), request);
  const legacyGrant = legacy && !legacy.items.some(item => item.decision) ? { grant: legacy, controlled: false } : undefined;
  if (current === undefined) return legacyGrant;
  if (!object(current) || current.version !== 2 || !Array.isArray(current.grants)) return;
  if (!matchingGrants(current.grants, request).length) return legacyGrant;
  const grant = findGrant(current, request);
  // 迁移同一绑定时先撤旧授权，防止旧程序仍按旧文件发放材料。
  if (legacy || !grant) return;
  return { grant, controlled: true };
}
