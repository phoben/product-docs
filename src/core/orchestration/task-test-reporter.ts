import type { TestEvent } from 'node:test/reporters';

export default async function* report(events: AsyncIterable<TestEvent>) {
  for await (const event of events) {
    if (event.type !== 'test:pass' && event.type !== 'test:fail') continue;
    const { name, nesting, skip, todo, details } = event.data;
    if (nesting !== 0 || details.type !== 'test') continue;
    const actual = skip !== undefined && skip !== false ? 'skipped'
      : todo !== undefined && todo !== false ? 'todo' : event.type === 'test:pass' ? 'pass' : 'fail';
    yield JSON.stringify({ name, actual }) + '\n';
  }
}
