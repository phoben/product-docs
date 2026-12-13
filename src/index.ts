#!/usr/bin/env node
// Hook 保持独立轻量入口，避免加载浏览器和媒体依赖。
if (process.argv[2] === 'hook') {
  const { runHook } = await import('./cli/hook.ts');
  await runHook(process.argv.slice(3));
} else if (process.argv[2] === 'mcp') {
  const { serveMcp } = await import('./adapters/mcp/server.ts');
  await serveMcp(process.argv.slice(3));
} else {
  const { run } = await import('./cli/main.ts');
  await run(process.argv.slice(2));
}
