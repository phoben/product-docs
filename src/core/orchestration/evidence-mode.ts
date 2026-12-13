export const evidenceCapabilityRequired = {
  status: 'blocked' as const,
  code: 'EVIDENCE_CAPABILITY_REQUIRED' as const,
  message: '当前入口或范围无法执行所要求的检查。请核对协议版本、范围和独立检查报告。',
};

export function evidenceMode() {
  const mode = process.env.ONTOWICK_EVIDENCE_MODE ?? 'compatible';
  if (mode === 'compatible' || mode === 'observe' || mode === 'strict' || mode === 'rollback') return mode;
}

export function evidenceCapabilities() {
  const mode = evidenceMode();
  return mode ? { status: 'completed' as const, protocol: 1 as const, mode } : evidenceCapabilityRequired;
}
