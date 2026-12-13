// 脱敏样例：普通 A 仓允许累计超收 5%，按整件向下取整。
export function allowsReceipt(ordered: number, received: number) {
  return received <= Math.floor(ordered * 105 / 100);
}
