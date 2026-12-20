import { Ajv } from 'ajv';
import { readExternalAuthority } from '../knowledge/evaluation.ts';

const backendId = (value: unknown): value is string => typeof value === 'string' && /^[a-z0-9_-]{1,96}$/.test(value);

const string = { type: 'string', minLength: 1, pattern: '\\S' };
const digest = { type: 'string', pattern: '^[a-f0-9]{64}$' };
const fields = (properties: Record<string, object>, required: string[] = []) =>
  ({ type: 'object', additionalProperties: false, properties, required });
const pin = fields({
  seal: digest, manifest_digest: digest, dataset: { type: 'string', pattern: '^[a-z0-9_-]{1,96}$' },
  document: { type: 'string', pattern: '^[a-z0-9_-]{1,96}$' },
}, ['seal', 'manifest_digest', 'dataset', 'document']);

export type RagReleasePin = { seal: string; manifest_digest: string; dataset: string; document: string };
export type RagReaderPolicy = {
  subject: string;
  permissionVersion: string;
  project: string;
  scope: string;
  role: string;
  language: string;
  product_version: string;
  knowledge_revision: number;
  deployment?: string;
  releases: RagReleasePin[];
  withdrawn?: RagReleasePin[];
};

const validPolicy = new Ajv({ ownProperties: true }).compile<RagReaderPolicy>(fields({
  subject: string, permissionVersion: string, project: string, scope: string, role: string, language: string,
  product_version: string, knowledge_revision: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
  deployment: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,95}$' },
  releases: { type: 'array', items: pin },
  withdrawn: { type: 'array', items: pin },
}, ['subject', 'permissionVersion', 'project', 'scope', 'role', 'language', 'product_version', 'knowledge_revision', 'releases']));

function checkedPins(items: RagReleasePin[] | undefined) {
  return items === undefined || items.every(item => backendId(item.dataset) && backendId(item.document));
}

function checkedPolicy(value: unknown): RagReaderPolicy {
  if (!validPolicy(value) || !checkedPins(value.releases) || !checkedPins(value.withdrawn)) {
    throw new Error('查询授权不可用');
  }
  return value;
}

export function ragPolicyConfigured() {
  return [process.env.ONTOWICK_MCP_POLICY, process.env.ONTOWICK_QUERY_POLICY_FILE].filter(value => value !== undefined).length === 1;
}

export async function readRagReaderPolicy(releaseDir: string, subject?: string): Promise<RagReaderPolicy> {
  const file = process.env.ONTOWICK_QUERY_POLICY_FILE;
  const inline = process.env.ONTOWICK_MCP_POLICY;
  if (!ragPolicyConfigured()) throw new Error('查询授权不可用');
  const raw = file !== undefined ? await readExternalAuthority(releaseDir, file) : JSON.parse(inline!);
  const policy = checkedPolicy(raw);
  if (subject !== undefined && policy.subject !== subject) throw new Error('查询授权不可用');
  return policy;
}

function pinMatches(item: RagReleasePin, indexed: RagReleasePin) {
  return item.seal === indexed.seal && item.manifest_digest === indexed.manifest_digest &&
    item.dataset === indexed.dataset && item.document === indexed.document;
}

function policyBindsScope(policy: RagReaderPolicy, manifest: Record<string, unknown>, knowledgeRevision: number) {
  return policy.project === manifest.project && policy.scope === manifest.scope && policy.role === manifest.role &&
    policy.language === manifest.language && policy.knowledge_revision === knowledgeRevision;
}

function policyBindsVersion(policy: RagReaderPolicy, manifest: Record<string, unknown>, runtimeVersion?: string) {
  return policy.product_version === (runtimeVersion ?? manifest.product_version);
}

export function policyAllowsRelease(policy: RagReaderPolicy, manifest: Record<string, unknown>, indexed: {
  seal: string; manifest_digest: string; dataset: string; document: string; knowledge_revision: number;
}) {
  return policy.releases.length > 0 && policyBindsScope(policy, manifest, indexed.knowledge_revision) &&
    policyBindsVersion(policy, manifest) && policy.releases.some(item => pinMatches(item, indexed));
}

export function policyAllowsDeployedRelease(policy: RagReaderPolicy, manifest: Record<string, unknown>, indexed: {
  seal: string; manifest_digest: string; dataset: string; document: string; knowledge_revision: number;
}, runtimeVersion: string) {
  return policy.releases.length > 0 && policyBindsScope(policy, manifest, indexed.knowledge_revision) &&
    policyBindsVersion(policy, manifest, runtimeVersion) && policy.releases.some(item => pinMatches(item, indexed));
}

export function policyWithdrawsRelease(policy: RagReaderPolicy, manifest: Record<string, unknown>, indexed: {
  seal: string; manifest_digest: string; dataset: string; document: string; knowledge_revision: number;
}) {
  return !policyAllowsRelease(policy, manifest, indexed) && policyBindsScope(policy, manifest, indexed.knowledge_revision) &&
    policyBindsVersion(policy, manifest) && (policy.withdrawn ?? []).some(item => pinMatches(item, indexed));
}

export function publicPolicyView(policy: RagReaderPolicy | undefined) {
  if (!policy) return { permission_version: null, authorized: false };
  return { permission_version: policy.permissionVersion, authorized: policy.releases.length > 0,
    subject: policy.subject, project: policy.project, role: policy.role };
}
