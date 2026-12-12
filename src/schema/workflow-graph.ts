import type { Workflow, Transition } from './workflow.ts';

function walk(start: readonly string[], neighbors: (state: string) => readonly string[]) {
  const states = new Set(start);
  for (const state of states) {
    for (const next of neighbors(state)) states.add(next);
  }
  return states;
}

// 用显式栈完成两遍遍历，回圈和长流程都不会递归耗尽调用栈。
function components(states: ReadonlySet<string>, outgoing: (state: string) => readonly Transition[], incoming: Map<string, string[]>) {
  const visited = new Set<string>();
  const finished: string[] = [];
  for (const state of states) {
    if (visited.has(state)) continue;
    const stack = [{ state, outgoing: outgoing(state).values() }];
    visited.add(state);
    while (stack.length) {
      const current = stack.at(-1)!;
      const next = current.outgoing.next();
      if (next.done) {
        finished.push(current.state);
        stack.pop();
      } else if (!visited.has(next.value.to)) {
        visited.add(next.value.to);
        stack.push({ state: next.value.to, outgoing: outgoing(next.value.to).values() });
      }
    }
  }
  const assigned = new Set<string>();
  const result: Set<string>[] = [];
  for (const state of finished.reverse()) {
    if (assigned.has(state)) continue;
    const component = walk([state], node => (incoming.get(node) ?? []).filter(next => states.has(next) && !assigned.has(next)));
    result.push(component);
    for (const member of component) assigned.add(member);
  }
  return result;
}

export function inspectWorkflowGraph(workflow: Workflow, report: (code: string, field: string, message: string) => void) {
  const forward = new Map<string, Transition[]>(), reverse = new Map<string, string[]>();
  const edgePositions = new Map<Transition, number>();
  for (const [index, edge] of workflow.transitions.entries()) {
    if (!forward.has(edge.from)) forward.set(edge.from, []);
    if (!reverse.has(edge.to)) reverse.set(edge.to, []);
    forward.get(edge.from)!.push(edge);
    reverse.get(edge.to)!.push(edge.from);
    edgePositions.set(edge, index);
  }
  const outgoing = (state: string) => forward.get(state) ?? [];
  const reached = walk([workflow.start_state], state => outgoing(state).map(edge => edge.to));
  const canFinish = walk(workflow.end_states, state => reverse.get(state) ?? []);
  for (const [index, state] of workflow.states.entries()) {
    if (!reached.has(state)) {
      report('UNREACHABLE_STATE', 'states/' + index, '入口无法到达状态：' + state);
    } else if (!canFinish.has(state)) {
      report('NO_TERMINAL_PATH', 'states/' + index, '状态没有通往流程终点的路径：' + state);
    }
  }

  for (const component of components(reached, outgoing, reverse)) {
    const edges = [...component].flatMap(outgoing);
    const cycle = edges.find(edge => component.has(edge.to));
    if (!cycle) continue;
    if (edges.some(edge => !component.has(edge.to) && canFinish.has(edge.to) && edge.exit_condition?.trim() && edge.when.length)) continue;
    const backEdge = edges.find(edge => edge.to === component.values().next().value) ?? cycle;
    report('MISSING_EXIT_CONDITION', 'transitions/' + edgePositions.get(backEdge),
      '回圈须有一条带退出说明和可检查前提的出边，并通向流程终点：' + backEdge.key);
  }
  return {
    states: [...reached],
    transitions: [...reached].flatMap(state => outgoing(state).map(edge => edge.key)),
    terminal_states: workflow.end_states.filter(state => reached.has(state)),
  };
}
